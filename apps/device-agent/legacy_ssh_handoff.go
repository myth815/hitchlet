package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

//go:embed legacy_ssh_cleanup.sh
var legacySSHUnix string

//go:embed legacy_ssh_cleanup.ps1
var legacySSHWindows string

var legacyAccountName = regexp.MustCompile(`^hitchlet(-[0-9]{1,10})?$`)
var legacyAccountPrincipal = regexp.MustCompile(`^[A-Za-z0-9-]{1,96}$`)
var legacyPublicKey = regexp.MustCompile(`^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$`)

type legacySSHHandoff struct {
	Identity       string   `json:"identity"`
	InstallationID string   `json:"installationId"`
	OperationID    string   `json:"operationId"`
	Keys           []string `json:"publicKeys"`
	Account        struct {
		Username  string `json:"username"`
		Platform  string `json:"platform"`
		Principal string `json:"principal"`
		Marker    string `json:"marker"`
	} `json:"account"`
}

func registerLegacySSHCleanup(client devicechannel.Client, commands map[string]deviceCommandHandler) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		return
	}
	commands["host.legacy_ssh_cleanup"] = func(ctx context.Context, raw json.RawMessage) error {
		var command struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &command); err != nil {
			return err
		}
		if !relayID.MatchString(command.ID) {
			return nil
		}
		go func() {
			request, stop := context.WithTimeout(ctx, 25*time.Second)
			defer stop()
			_ = client.Respond(request, command.ID, 16_384, func(body []byte) (any, error) {
				var input legacySSHHandoff
				if err := json.Unmarshal(body, &input); err != nil {
					return map[string]string{"phase": "waiting"}, nil
				}
				return map[string]string{"phase": cleanLegacySSH(request, input)}, nil
			})
		}()
		return nil
	}
}

func cleanLegacySSH(ctx context.Context, input legacySSHHandoff) string {
	platform := "macos"
	if runtime.GOOS == "windows" {
		platform = "windows"
	}
	account := input.Account
	if account.Platform != platform || !legacyAccountName.MatchString(account.Username) ||
		!legacyAccountPrincipal.MatchString(account.Principal) || !relayID.MatchString(account.Marker) ||
		!relayID.MatchString(input.Identity) || !relayID.MatchString(input.OperationID) || !relayID.MatchString(input.InstallationID) ||
		len(input.Keys) == 0 {
		return "waiting"
	}
	var grants []string
	for _, key := range input.Keys {
		if !legacyPublicKey.MatchString(key) {
			return "waiting"
		}
		grants = append(grants, strings.Join([]string{account.Username, platform, account.Principal, account.Marker, key}, "|"))
	}
	history := strings.Join(grants, "\n")
	var command *exec.Cmd
	var prefix, program string
	if platform == "windows" {
		command = exec.CommandContext(ctx, "powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
			"& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))")
		prefix = "$ErrorActionPreference='Stop'\n$origin=''\n$automaticCleanup=$true\n" +
			"$controllerId='" + input.InstallationID + "'\n$cleanupIdentity='" + input.Identity + "'\n$cleanupGrants='" + history +
			"'\n$expectedUser='" + account.Username + "'\n$expectedPrincipal='" + account.Principal +
			"'\n$expectedMarker='" + account.Marker + "'\n"
		program = legacySSHWindows
	} else {
		command = exec.CommandContext(ctx, "/bin/sh", "-eu", "-s")
		prefix = "origin=''\nautomatic_cleanup=1\ncontroller_id='" + input.InstallationID +
			"'\ncleanup_identity='" + input.Identity + "'\ncleanup_grants='" + history +
			"'\nexpected_user='" + account.Username + "'\nexpected_principal='" + account.Principal +
			"'\nexpected_marker='" + account.Marker + "'\n"
		program = legacySSHUnix
	}
	command.Stdin = strings.NewReader(prefix + program)
	output, err := command.Output()
	if err != nil {
		return "waiting"
	}
	for _, line := range strings.Fields(string(output)) {
		switch line {
		case "HITCHLET_SSH_COMPLETED":
			return "completed"
		case "HITCHLET_SSH_PRESERVED":
			return "preserved"
		}
	}
	return "waiting"
}
