# device-agent tenant package

`internal/tenant` owns the tenant-side Runtime socket tool protocol, workload
bootstrap, tool command actions, launch supervision, and process execution
extracted from the device agent `main` package.

## Entry points

- `StartWorkload(args)` implements `hitchlet init`: mounts required startup
  tools through the Runtime socket, optionally confirms the startup receipt, and
  executes the workload on Linux.
- `RunTool(args)` implements `hitchlet tool run`, requesting the Runtime entry
  point and executing it.
- `Action(out, action, args)` implements `hitchlet tool prepare|mount|deactivate|unmount`,
  requesting the action and printing a confirmed mount path.
- `Environment(out, args)` implements `hitchlet tool env <tool> --json`.
- `LaunchTool(args)` implements `hitchlet tool launch`, taking the shared mount
  lease via `flock`, verifying the active entry, inheriting non-close-on-exec
  descriptors, forwarding terminal signals, and preserving exit codes.
- `CommandExit` carries a launched tool's exit status for the CLI entry point.

## Entry dependencies

- The package depends only on the Go standard library; it does not import
  `package main` or any other `internal/*` package.
- The Runtime socket protocol, timeouts, retry behavior, and receipt limits live
  in `runtime.go`; Runtime actions/exec helpers live in `workload.go`.
- Platform behavior is split by build constraints: `launch_linux.go` and
  `launch_other.go` (`!linux`), and `exec_unix.go` (`!windows`) and
  `exec_windows.go`.

## Local verification

Run from `apps/device-agent` (using the workspace Go binary/environment):

```sh
go test ./internal/tenant
GOOS=linux GOARCH=arm64 go build ./internal/tenant
GOOS=linux GOARCH=amd64 go build ./internal/tenant
GOOS=windows GOARCH=amd64 go build ./internal/tenant
GOOS=windows GOARCH=arm64 go build ./internal/tenant
GOOS=darwin GOARCH=arm64 go build ./internal/tenant
gofmt -l internal/tenant
```
