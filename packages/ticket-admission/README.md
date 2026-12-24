# Ticket admission

Application freezes the consumer request. Placement chooses a candidate and submits the entire reservation through one port. Ticket lifecycle owns the state transitions and delegation rules. The adapter rechecks current authority, capacity and deadlines before committing. No admission code imports an SQL implementation.

Build with `pnpm --filter @hitchlet/ticket-admission... build`. Run the package tests with `pnpm --filter @hitchlet/ticket-admission test`. The Backend receipt and admission suites exercise concurrent changes.
