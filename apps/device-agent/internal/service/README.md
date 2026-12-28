# device-agent service package

`internal/service` owns the device identity/config, install/remove lifecycle, platform service definitions, and signal/SCM entrypoints extracted from the device agent `main` package.

## Entry dependencies

- The main package supplies `InstallCallbacks.Prepare` (macOS retired desktop-account reconciliation) and passes its agent loop as `AgentRunner` to `RunAsService`. Passive installation reads the running service's first registration result locally.
- The package depends only on the Go standard library and `golang.org/x/sys/windows` for Windows SCM/ACL behavior; it does not import the main package.
- Platform behavior is split by build constraints: `service_linux.go`, `service_darwin.go`, `service_windows.go`, and the shared Unix file `service_unix.go` (`//go:build linux || darwin`).

## Local verification

Run from `apps/device-agent`:

```sh
go test ./internal/service
GOOS=linux GOARCH=arm64 go build ./internal/service
GOOS=darwin GOARCH=arm64 go build ./internal/service
GOOS=windows GOARCH=amd64 go build ./internal/service
```

The main package may be temporarily uncompilable while its callers are adapted to the exported API.
