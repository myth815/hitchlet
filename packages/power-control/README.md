# Power control

Host power coordinates live device observations, usage protection, wake routes and supply operations. Instance power checks the current allocation, parent availability and original native identity. Only the adapter reads the durable facts, claims the operation and talks to the provider. A failed acknowledgement is resolved by native readback.

Build with `pnpm --filter @hitchlet/power-control... build`. Run its tests with `pnpm --filter @hitchlet/power-control test`. The Backend power tests cover shared login, active claims, restart and recovery.
