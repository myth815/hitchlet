# Device remote access

One Controller owns the coordinator for all registered devices. The coordinator resolves machine identity, serializes desktop changes per machine and publishes a binding after verifying the native endpoint. Its caller supplies the live command channel, credential store and native transport. Lease authorization belongs to the separate tenant path.

Build with `pnpm --filter @hitchlet/device-remote... build`. Run its tests with `pnpm --filter @hitchlet/device-remote test`. The Backend device-desktop-binding and browser-remote suites exercise the shared entry point.
