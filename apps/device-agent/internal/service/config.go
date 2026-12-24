package service

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
)

type Config struct {
	Controller string `json:"controller"`
	Identity   string `json:"identity"`
	Credential string `json:"credential"`
	Name       string `json:"name,omitempty"`
}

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

func ReadConfig(directory string) (Config, error) {
	var cfg Config
	file, err := os.Open(filepath.Join(directory, "device.json"))
	if err != nil {
		return cfg, err
	}
	defer file.Close()
	if err := json.NewDecoder(io.LimitReader(file, 16384)).Decode(&cfg); err != nil {
		return cfg, fmt.Errorf("read installed device identity: %w", err)
	}
	if _, err := ControllerURL(cfg.Controller); err != nil || cfg.Identity == "" || cfg.Credential == "" {
		return cfg, errors.New("installed device identity is incomplete")
	}
	return cfg, nil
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
