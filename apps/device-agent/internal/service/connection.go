package service

import (
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
)

// ExportConnection reads the installed direction. A listener's bind address may be
// private or wildcard, so the operator supplies the actual origin seen by the Controller.
func ExportConnection(out io.Writer, args []string) error {
	flags := flag.NewFlagSet("connection", flag.ContinueOnError)
	state := flags.String("state", StateDirectory(), "Service state directory")
	origin := flags.String("origin", "", "Reachable origin of the installed listener")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected connection argument")
	}
	cfg, err := ReadConfig(*state)
	if err != nil {
		return err
	}
	declaration := struct {
		Identity    string `json:"identity"`
		Direction   string `json:"direction"`
		Origin      string `json:"origin,omitempty"`
		Credential  string `json:"credential,omitempty"`
		Certificate string `json:"certificate,omitempty"`
	}{Identity: cfg.Identity, Direction: "device"}
	if cfg.Listener != nil {
		endpoint, err := ControllerURL(*origin)
		if err != nil {
			return errors.New("provide the listener's reachable HTTP or HTTPS origin with --origin")
		}
		declaration.Direction = "controller"
		declaration.Origin = endpoint.String()
		declaration.Credential = cfg.Credential
		if cfg.InstallationID != "" {
			if endpoint.Scheme != "https" {
				return errors.New("managed listener requires HTTPS")
			}
			certificate, err := os.ReadFile(cfg.Listener.Certificate)
			if err != nil {
				return err
			}
			declaration.Certificate = string(certificate)
		}
	} else if *origin != "" {
		return errors.New("this device connects to its Controller; --origin applies to an installed listener")
	}
	return json.NewEncoder(out).Encode(declaration)
}
