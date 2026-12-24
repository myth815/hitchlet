# device-agent desktop package

`internal/desktop` owns the managed desktop account lifecycle, desktop
configuration/probe/retire behavior, and the `device.desktop`,
`device.desktop.managed`, and `device.desktop.relay` command handlers extracted
from the device agent `main` package.

## Entry points

- `Platform` is the native desktop platform (`linux`, `macos`, or `windows`),
  selected by the platform file.
- `ErrCleanupPending` reports a revoked managed desktop account whose local
  native account still requires administrator cleanup.
- `Register` installs the desktop command handlers on the current device
  connection.
- `Retire` removes retained Linux desktop units for a state directory and is a
  no-op on other platforms.
- `RemoveManagedDesktopAccount` removes the current device's managed local
  account and ownership record.
- `ReconcileRetiredDesktopAccount` clears a retained macOS account record after
  administrator deletion or reports pending cleanup.

## Entry dependencies

- `internal/devicechannel` for command handling, response frames, and desktop
  relay streams.
- `internal/service` for `StateDirectory`, `WriteInstalledFile`, `RemoveFile`,
  `CommandOutput`, and `RunCommand`.
- The package does not import `package main` or `internal/host`.
- Platform behavior is split by build constraints: `desktop_linux.go`,
  `desktop_darwin.go`, `desktop_windows.go`, `desktop_account_linux.go`,
  `desktop_account_darwin.go`, `desktop_account_windows.go`, and
  `desktop_retire_other.go` (`//go:build !linux`).
- Embedded platform assets live under `desktop/` (`tigervnc.sh`, `rdp.ps1`,
  and `managed-windows.ps1`).

## Local verification

Run from `apps/device-agent` (using the workspace Go binary/environment):

```sh
go test ./internal/desktop
GOOS=linux GOARCH=arm64 go build ./internal/desktop
GOOS=linux GOARCH=amd64 go build ./internal/desktop
GOOS=windows GOARCH=amd64 go build ./internal/desktop
GOOS=windows GOARCH=arm64 go build ./internal/desktop
GOOS=darwin GOARCH=arm64 go build ./internal/desktop
gofmt -l internal/desktop
```

The main package may be temporarily uncompilable while its callers are adapted
to the exported API.
