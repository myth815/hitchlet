package vm

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

type hyperVDescriptor struct {
	Name               string `json:"name"`
	ExportRoot         string `json:"exportRoot,omitempty"`
	ConfigRelativePath string `json:"configRelativePath"`
	GuestOS            string `json:"guestOs"`
	Generation         int    `json:"generation"`
	ExpectedDigest     string `json:"expectedDigest,omitempty"`
}

var hyperVTemplateName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func validTemplateName(name string) bool {
	return hyperVTemplateName.MatchString(name) && !strings.HasSuffix(name, ".") && filepath.IsLocal(name)
}

func templateArchivePath(filename string, create bool) (string, error) {
	name := strings.ToLower(filename)
	if !strings.HasSuffix(name, ".tar") && !strings.HasSuffix(name, ".tar.gz") {
		return "", errors.New("expected a .tar or .tar.gz template")
	}
	target, err := filepath.Abs(filename)
	if err != nil || !create {
		return target, err
	}
	if _, err := os.Lstat(target); err == nil {
		return "", fmt.Errorf("template archive %s: %w", target, os.ErrExist)
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	return target, nil
}

func templateRuntime(directory string) (*deviceVMRuntime, error) {
	runtime, err := loadDeviceVMRuntime(context.Background(), directory)
	if err == nil && runtime == nil {
		return nil, errors.New("install the Hyper-V Runtime before transferring templates")
	}
	return runtime, err
}

// TemplateCommand uses the installed Runtime for both source and destination proofs.
// The archive carries only the portable descriptor and the stopped Hyper-V export.
func TemplateCommand(out io.Writer, operation string, args []string) error {
	if platformVMEngine != "hyperv" {
		return errors.New("Hyper-V templates require a Windows device")
	}
	if !(operation == "pack" && len(args) == 2 || operation == "import" && len(args) == 1) {
		return errors.New("usage: hitchlet template pack <descriptor.json> <template.tar[.gz]> or hitchlet template import <template.tar[.gz]>")
	}
	filename, err := templateArchivePath(args[len(args)-1], operation == "pack")
	if err != nil {
		return err
	}
	directory := service.StateDirectory()
	runtime, err := templateRuntime(directory)
	if err != nil {
		return err
	}
	if operation == "pack" {
		return runtime.packTemplate(out, args[0], filename)
	}
	root := filepath.Join(directory, "engines", "hyperv-runtime", "templates")
	digest, err := importHyperVTemplate(filename, root, runtime.templateProof)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, digest)
	return err
}

func (runtime *deviceVMRuntime) packTemplate(out io.Writer, source, filename string) error {
	digest, err := runtime.templateProof("--inspect-template", source)
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	var descriptor hyperVDescriptor
	if err := json.Unmarshal(raw, &descriptor); err != nil {
		return err
	}
	descriptor.ExpectedDigest = digest
	if err := packHyperVTemplate(filename, descriptor); err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, digest)
	return err
}

func (runtime *deviceVMRuntime) templateProof(action, descriptor string) (string, error) {
	command := exec.Command(runtime.config.Node, runtime.config.Entrypoint, action, descriptor)
	command.Env = append(os.Environ(), "HITCHLET_HYPERV_RUNTIME_CONFIG="+runtime.config.Config)
	raw, err := command.Output()
	if err != nil {
		return "", fmt.Errorf("Hyper-V template verification failed: %w", err)
	}
	var proof struct {
		Digest string `json:"artifactDigest"`
	}
	if err := json.Unmarshal(raw, &proof); err != nil {
		return "", err
	}
	if !strings.HasPrefix(proof.Digest, "sha256:") || !vmAssetDigest.MatchString(strings.TrimPrefix(proof.Digest, "sha256:")) {
		return "", errors.New("invalid Hyper-V template proof")
	}
	return proof.Digest, nil
}

func packHyperVTemplate(filename string, descriptor hyperVDescriptor) (err error) {
	root := descriptor.ExportRoot
	target, err := filepath.Abs(filename)
	if err != nil {
		return err
	}
	relative, err := filepath.Rel(root, target)
	if err == nil && filepath.IsLocal(relative) {
		return errors.New("write the template archive outside its export directory")
	}
	descriptor.ExportRoot = ""
	descriptor.ConfigRelativePath = filepath.ToSlash(descriptor.ConfigRelativePath)
	data, err := json.Marshal(descriptor)
	if err != nil {
		return err
	}
	output, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer func() {
		err = errors.Join(err, output.Close())
		if err != nil {
			err = errors.Join(err, os.Remove(target))
		}
	}()
	var stream io.Writer = output
	if strings.EqualFold(filepath.Ext(filename), ".gz") {
		compressed, err := gzip.NewWriterLevel(output, gzip.BestSpeed)
		if err != nil {
			return err
		}
		defer func() { err = errors.Join(err, compressed.Close()) }()
		stream = compressed
	}
	archive := tar.NewWriter(stream)
	defer func() { err = errors.Join(err, archive.Close()) }()
	if err := archive.WriteHeader(&tar.Header{Name: "descriptor.json", Mode: 0600, Size: int64(len(data))}); err != nil {
		return err
	}
	if _, err := archive.Write(data); err != nil {
		return err
	}
	return filepath.WalkDir(root, func(file string, item fs.DirEntry, err error) error {
		if err != nil || item.IsDir() {
			return err
		}
		info, err := item.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return errors.New("Hyper-V exports must contain regular files only")
		}
		relative, err := filepath.Rel(root, file)
		if err != nil {
			return err
		}
		if err := archive.WriteHeader(&tar.Header{Name: "export/" + filepath.ToSlash(relative), Mode: 0600, Size: info.Size()}); err != nil {
			return err
		}
		input, err := os.Open(file)
		if err != nil {
			return err
		}
		defer input.Close()
		_, err = io.Copy(archive, input)
		return err
	})
}

func importHyperVTemplate(filename, root string, seal func(string, string) (string, error)) (result string, err error) {
	input, err := os.Open(filename)
	if err != nil {
		return "", err
	}
	defer input.Close()
	var stream io.Reader = input
	if strings.EqualFold(filepath.Ext(filename), ".gz") {
		compressed, err := gzip.NewReader(input)
		if err != nil {
			return "", err
		}
		defer compressed.Close()
		stream = compressed
	}
	archive := tar.NewReader(stream)
	header, err := archive.Next()
	if err != nil || header.Name != "descriptor.json" || header.Typeflag != tar.TypeReg || header.Size > 64*1024 {
		return "", errors.New("missing Hyper-V template descriptor")
	}
	var descriptor hyperVDescriptor
	decoder := json.NewDecoder(archive)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&descriptor); err != nil {
		return "", err
	}
	if !validTemplateName(descriptor.Name) || descriptor.ExportRoot != "" ||
		!strings.HasPrefix(descriptor.ExpectedDigest, "sha256:") || !vmAssetDigest.MatchString(strings.TrimPrefix(descriptor.ExpectedDigest, "sha256:")) {
		return "", errors.New("invalid portable Hyper-V template descriptor")
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return "", err
	}
	target := filepath.Join(root, descriptor.Name)
	if err := os.Mkdir(target, 0700); err != nil {
		return "", err
	}
	complete := false
	defer func() {
		if !complete {
			err = errors.Join(err, os.RemoveAll(target))
		}
	}()
	descriptor.ExportRoot = filepath.Join(target, "export")
	if err := extractHyperVTemplate(archive, descriptor.ExportRoot, descriptor.GuestOS == "windows"); err != nil {
		return "", err
	}
	// Finish reading the gzip trailer before making the template visible.
	if _, err := io.Copy(io.Discard, stream); err != nil {
		return "", err
	}
	data, err := json.Marshal(descriptor)
	if err != nil {
		return "", err
	}
	file := filepath.Join(target, "descriptor.json")
	if err := os.WriteFile(file, data, 0600); err != nil {
		return "", err
	}
	digest, err := seal("--seal-template", file)
	if err != nil {
		return "", err
	}
	complete = true
	return digest, nil
}

func extractHyperVTemplate(archive *tar.Reader, root string, sealDisks bool) error {
	for {
		header, err := archive.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		relative, ok := strings.CutPrefix(header.Name, "export/")
		if !ok || header.Typeflag != tar.TypeReg || path.Clean(relative) != relative ||
			!filepath.IsLocal(filepath.FromSlash(relative)) || strings.ContainsAny(relative, "\\:") {
			return errors.New("invalid Hyper-V export entry")
		}
		for _, part := range strings.Split(relative, "/") {
			if strings.HasSuffix(part, " ") || strings.HasSuffix(part, ".") {
				return errors.New("ambiguous Hyper-V export path")
			}
		}
		target := filepath.Join(root, filepath.FromSlash(relative))
		if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			return err
		}
		output, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(output, archive)
		if err := errors.Join(copyErr, output.Close()); err != nil {
			return err
		}
		if sealDisks && strings.EqualFold(filepath.Ext(target), ".vhdx") {
			if err := os.Chmod(target, 0444); err != nil {
				return err
			}
		}
	}
}
