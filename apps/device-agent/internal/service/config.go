package service

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
)

// Listener opts this device into Controller-initiated management connections.
type Listener struct {
	Address     string `json:"address"`
	Certificate string `json:"certificate,omitempty"`
	Key         string `json:"key,omitempty"`
}

func (listener Listener) validate() error {
	_, port, err := net.SplitHostPort(listener.Address)
	number, parseErr := strconv.Atoi(port)
	if err != nil || parseErr != nil || number < 1 || number > 65535 {
		return errors.New("listen address must specify host:port")
	}
	if (listener.Certificate == "") != (listener.Key == "") {
		return errors.New("provide both the TLS certificate and key")
	}
	return nil
}

type Config struct {
	Listener       *Listener `json:"-"`
	Controller     string    `json:"controller,omitempty"`
	InstallationID string    `json:"installationId,omitempty"`
	Identity       string    `json:"identity"`
	Credential     string    `json:"credential"`
	Name           string    `json:"name,omitempty"`
}

var installationID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func ControllerURL(value string) (*url.URL, error) {
	address, err := url.Parse(value)
	if err != nil || (address.Scheme != "http" && address.Scheme != "https") ||
		address.Hostname() == "" || address.User != nil ||
		(address.Path != "" && address.Path != "/") || address.RawQuery != "" || address.Fragment != "" {
		return nil, errors.New("provide the Controller origin, for example http://controller:14301")
	}
	address.Path = ""
	return address, nil
}

func NewConfig(controller, name string) Config {
	id := make([]byte, 16)
	rand.Read(id)
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	secret := make([]byte, 32)
	rand.Read(secret)
	return Config{
		Controller: controller,
		Identity:   fmt.Sprintf("%x-%x-%x-%x-%x", id[0:4], id[4:6], id[6:8], id[8:10], id[10:16]),
		Credential: base64.RawURLEncoding.EncodeToString(secret),
		Name:       name,
	}
}

func readIdentity(directory string) (Config, error) {
	var cfg Config
	file, err := os.Open(filepath.Join(directory, "device.json"))
	if err != nil {
		return cfg, err
	}
	defer file.Close()
	if err := json.NewDecoder(io.LimitReader(file, 16384)).Decode(&cfg); err != nil {
		return cfg, fmt.Errorf("read installed device identity: %w", err)
	}
	_, originErr := ControllerURL(cfg.Controller)
	validOwner := cfg.InstallationID == "" && originErr == nil ||
		cfg.Controller == "" && installationID.MatchString(cfg.InstallationID)
	if !validOwner || cfg.Identity == "" || cfg.Credential == "" {
		return cfg, errors.New("installed device identity is incomplete")
	}
	return cfg, nil
}

type listenerRecord struct {
	Identity string `json:"identity"`
	Listener
}

func ReadConfig(directory string) (Config, error) {
	cfg, err := readIdentity(directory)
	if err != nil {
		return cfg, err
	}
	f, err := os.Open(filepath.Join(directory, "listener.json"))
	if errors.Is(err, os.ErrNotExist) {
		if cfg.InstallationID != "" {
			return cfg, errors.New("missing managed listener settings")
		}
		return cfg, nil
	}
	if err != nil {
		return cfg, err
	}
	defer f.Close()
	var saved listenerRecord
	if err := json.NewDecoder(io.LimitReader(f, 16384)).Decode(&saved); err != nil {
		return cfg, fmt.Errorf("read listener settings: %w", err)
	}
	if saved.Identity == cfg.Identity {
		cfg.Listener = &saved.Listener
		if cfg.InstallationID != "" && cfg.Listener.Certificate == "" {
			return cfg, errors.New("managed listener requires TLS")
		}
		return cfg, cfg.Listener.validate()
	}
	if cfg.InstallationID != "" {
		return cfg, errors.New("listener identity does not match device")
	}
	return cfg, nil
}

// Updating the transport must never rewrite credentials or an in-progress retirement record.
func saveListener(directory, identity string, listener *Listener) error {
	path := filepath.Join(directory, "listener.json")
	if listener == nil {
		return RemoveFile(path)
	}
	return WriteInstalledFile(path, 0600, func(w io.Writer) error { return json.NewEncoder(w).Encode(listenerRecord{identity, *listener}) })
}

func CreateConfig(directory string, cfg Config) error {
	if err := PrepareStateDirectory(directory); err != nil {
		return err
	}
	file, err := os.CreateTemp(directory, ".device-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := json.NewEncoder(file).Encode(cfg); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Link(file.Name(), filepath.Join(directory, "device.json"))
}
