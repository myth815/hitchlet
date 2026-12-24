# device-agent power package

`internal/power` owns device power commands, Wake-on-LAN inventory and packet
sending, native AC-recovery probing, and the single miIO relay exchange
extracted from the device agent `main` package.

## Entry points

- `Register` installs the `device.power`, `device.wol`, and `device.miio`
  command handlers on the current device connection. Each command validates
  the request ID, runs asynchronously with the existing 12 second timeout, and
  uses the channel's bounded response limit (256 bytes for power/WOL, 4096
  bytes for miIO).
- `CollectInventory` probes native AC recovery and WOL interfaces for host
  inventory, running the AC probe in parallel with the WOL scan.

## Entry dependencies

- `internal/devicechannel` for command handling and response frames.
- `internal/host` for `ACRecoveryMode` and its constants, `WolInterface`, and
  `InteractivePresence` (checked immediately before committing a guarded power
  request).
- `internal/service` for `RunCommand` and `CommandOutput`.
- The package does not import `package main`; its only internal dependencies
  are `internal/devicechannel`, `internal/host`, and `internal/service`.
- Platform behavior is split by file-name build constraints:
  `device_power_{darwin,linux,windows}.go`,
  `ac_recovery_{darwin,linux,windows}.go` (plus `ac_recovery_cim.go` for the
  replayable Windows CIM reply), and `wol_{darwin,linux,windows}.go`.

## Local verification

Run from `apps/device-agent` (using the workspace Go binary/environment):

```sh
go test ./internal/power
GOOS=linux GOARCH=arm64 go build ./internal/power
GOOS=linux GOARCH=amd64 go build ./internal/power
GOOS=windows GOARCH=amd64 go build ./internal/power
GOOS=windows GOARCH=arm64 go build ./internal/power
GOOS=darwin GOARCH=arm64 go build ./internal/power
gofmt -l internal/power
```
