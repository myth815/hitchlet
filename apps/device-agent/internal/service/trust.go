package service

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// Trust is private to the device service. Neither the host trust store nor a
// user's certificate configuration is changed.
type Trust struct {
	InstallationID   string `json:"installationId"`
	CA               string `json:"ca"`
	Certificate      string `json:"certificate"`
	ManagementOrigin string `json:"managementOrigin,omitempty"`
}

type CertificateRequest struct {
	Identity string `json:"identity"`
	Request  string `json:"request"`
}

func trustPath(directory string) string {
	return filepath.Join(directory, "device-trust.json")
}

func keyPath(directory string) string {
	return filepath.Join(directory, "device-key.pem")
}

// RequestCertificate keeps the key stable across retries and ordinary renewals.
func RequestCertificate(directory, identity string) (CertificateRequest, error) {
	var request CertificateRequest
	private, err := deviceKey(directory)
	if err != nil {
		return request, err
	}
	csr, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
		Subject: pkix.Name{CommonName: identity},
	}, private)
	if err != nil {
		return request, err
	}
	return CertificateRequest{
		Identity: identity,
		Request:  string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: csr})),
	}, nil
}

func ReadTrust(directory string) (*Trust, error) {
	data, err := os.ReadFile(trustPath(directory))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var trust Trust
	if err := json.Unmarshal(data, &trust); err != nil {
		return nil, err
	}
	return &trust, nil
}

// A passive service that was offline past expiry can recover through its
// original HTTPS enrollment origin using the same installation key.
func (trust Trust) Expired() bool {
	block, _ := pem.Decode([]byte(trust.Certificate))
	if block == nil {
		return false
	}
	certificate, err := x509.ParseCertificate(block.Bytes)
	return err == nil && !time.Now().Before(certificate.NotAfter)
}

func (trust Trust) TLS(directory string, listener bool) (*tls.Config, error) {
	key, err := os.ReadFile(keyPath(directory))
	if err != nil {
		return nil, err
	}
	pair, err := tls.X509KeyPair([]byte(trust.Certificate), key)
	if err != nil {
		return nil, err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(trust.CA)) {
		return nil, errors.New("invalid installation CA")
	}
	config := &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}}
	if listener {
		config.ClientCAs = roots
		config.ClientAuth = tls.RequireAndVerifyClientCert
	} else {
		config.RootCAs = roots
	}
	config.VerifyConnection = func(state tls.ConnectionState) error {
		if len(state.PeerCertificates) == 0 || state.PeerCertificates[0].Subject.CommonName != trust.InstallationID {
			return errors.New("unexpected Controller identity")
		}
		return nil
	}
	return config, nil
}

// InstallTrust validates the complete replacement before making it visible to
// new handshakes. A broken update leaves the current trust file intact.
func InstallTrust(directory string, cfg Config, trust Trust, host string) (*tls.Config, error) {
	if !installationID.MatchString(trust.InstallationID) ||
		(cfg.InstallationID != "" && cfg.InstallationID != trust.InstallationID) {
		return nil, errors.New("invalid installation identity")
	}
	current, err := ReadTrust(directory)
	if err != nil {
		return nil, err
	}
	if current != nil && current.InstallationID != trust.InstallationID {
		return nil, errors.New("device belongs to a different installation")
	}
	listener := host != ""
	config, err := trust.TLS(directory, listener)
	if err != nil {
		return nil, err
	}
	leaf := config.Certificates[0].Leaf
	if leaf.Subject.CommonName != cfg.Identity || leaf.IsCA {
		return nil, errors.New("invalid device identity")
	}
	options := x509.VerifyOptions{Roots: config.RootCAs, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
	if listener {
		options.Roots = config.ClientCAs
		options.KeyUsages = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
		options.DNSName = host
	} else {
		origin, err := ControllerURL(trust.ManagementOrigin)
		if err != nil || origin.Scheme != "https" {
			return nil, errors.New("invalid management address")
		}
	}
	if _, err := leaf.Verify(options); err != nil {
		return nil, err
	}
	err = WriteInstalledFile(trustPath(directory), 0600, func(w io.Writer) error {
		return json.NewEncoder(w).Encode(trust)
	})
	return config, err
}

func RemoveTrust(directory string) error {
	return errors.Join(RemoveFile(trustPath(directory)), RemoveFile(keyPath(directory)))
}

// Bootstrap uses the original enrollment address before a management channel exists.
func Enroll(ctx context.Context, directory string, cfg Config) (*Trust, *tls.Config, error) {
	origin, err := ControllerURL(cfg.Controller)
	if err != nil {
		return nil, nil, err
	}
	request, err := RequestCertificate(directory, cfg.Identity)
	if err != nil {
		return nil, nil, err
	}
	data, err := json.Marshal(request)
	if err != nil {
		return nil, nil, err
	}
	post, err := http.NewRequestWithContext(ctx, http.MethodPost, origin.String()+"/join/device/enroll", bytes.NewReader(data))
	if err != nil {
		return nil, nil, err
	}
	post.Header.Set("Content-Type", "application/json")
	client := *http.DefaultClient
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	response, err := client.Do(post)
	if err != nil {
		return nil, nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, nil, errors.New("device registration was not accepted")
	}
	var trust Trust
	if err := json.NewDecoder(io.LimitReader(response.Body, 32768)).Decode(&trust); err != nil {
		return nil, nil, err
	}
	config, err := InstallTrust(directory, cfg, trust, "")
	return &trust, config, err
}

func deviceKey(directory string) (any, error) {
	key, err := os.ReadFile(keyPath(directory))
	if errors.Is(err, os.ErrNotExist) {
		private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return nil, err
		}
		der, err := x509.MarshalPKCS8PrivateKey(private)
		if err != nil {
			return nil, err
		}
		if err := WriteInstalledFile(keyPath(directory), 0600, func(file io.Writer) error {
			return pem.Encode(file, &pem.Block{Type: "PRIVATE KEY", Bytes: der})
		}); err != nil {
			return nil, err
		}
		return private, nil
	}
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(key)
	if block == nil {
		return nil, errors.New("invalid device key")
	}
	return x509.ParsePKCS8PrivateKey(block.Bytes)
}
