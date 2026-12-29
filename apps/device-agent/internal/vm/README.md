# device-agent vm package

`internal/vm` owns native Tart/Hyper-V engine observation, setup, retirement,
engine asset staging/unpacking, managed VM Runtime configuration, and the VM
Runtime pipe protocol extracted from the device agent `main` package.

## Entry points

- `ObserveEngine(ctx)` reports the native VM backend name (`tart` on macOS when
  Tart is present or `hyperv` on Windows when Hyper-V is enabled). A confirmed
  absent engine yields an empty name. An inconclusive native Windows query
  yields an error, including device-session cancellation.
- `RegisterSetup(serviceContext, client, directory, commands, runtimePrepared)`
  installs the `vm.engine.prepare` and `vm.engine.retire` command handlers when a
  native engine is available for the platform.
- `StartAgentRuntime(ctx, directory)` loads the managed VM Runtime for a device
  connection and returns the `agent.Runtime` adapter and its release function.
- `RetireHostEngine(ctx, directory)` drops the device-owned native engine during
  device retirement when local namespace and use can be confirmed.
- `RestartRequired(err)` reports whether a VM engine retirement error requires
  exiting the service for a reboot.

## Entry dependencies

- `internal/agent` for the `agent.Runtime` interface implemented by the VM
  Runtime adapter.
- `internal/devicechannel` for command handling, response frames, and artifact
  opening via `Client.OpenArtifact`.
- `internal/service` for installed-file writes, removals, and command output.
- The package does not import `package main` or any other `internal/*` package
  outside the list above.
- Platform behavior is split by build constraints:
  `vm_engine_setup_darwin.go`, `vm_engine_setup_windows.go`,
  `vm_engine_setup_other.go` (`!darwin && !windows`),
  `vm_engine_observe_darwin.go`, `vm_engine_observe_windows.go`, and
  `vm_engine_observe_other.go` (`!darwin && !windows`).
- Shared files: `vm_engine_assets.go`, `vm_engine_runtime.go`,
  `vm_engine_retirement.go`, `vm_engine_setup.go`, and `vm_runtime.go`.

## Local verification

Run from `apps/device-agent` (using the workspace Go binary/environment):

```sh
go test ./internal/vm
GOOS=linux GOARCH=arm64 go build ./internal/vm
GOOS=linux GOARCH=amd64 go build ./internal/vm
GOOS=windows GOARCH=amd64 go build ./internal/vm
GOOS=windows GOARCH=arm64 go build ./internal/vm
GOOS=darwin GOARCH=arm64 go build ./internal/vm
gofmt -l internal/vm
```
