import type { ExecutionPort } from "@hitchlet/execution-contract";
import {
  InventoryCheckoutProviderVerification,
  type VerifyNativeCheckoutProvider,
} from "@hitchlet/inventory";
import type { Storage } from "@hitchlet/sqlite";
import { SQLiteCheckoutProviderVerificationStore } from "@hitchlet/sqlite/inventory";

type NativeVerifier = ExecutionPort & {
  verifyCheckoutCapabilities: VerifyNativeCheckoutProvider;
};
function hasVerifier(
  provider: ExecutionPort | undefined,
): provider is NativeVerifier {
  return (
    !!provider &&
    "verifyCheckoutCapabilities" in provider &&
    typeof provider.verifyCheckoutCapabilities === "function"
  );
}

/** Runs actual native qualification on first healthy registration/revision, outside ordinary Ticket lanes. */
export class CheckoutQualificationCoordinator {
  private readonly store: SQLiteCheckoutProviderVerificationStore;
  private readonly verification: InventoryCheckoutProviderVerification;
  private readonly pending = new Map<string, Promise<void>>();
  private providers: Readonly<Record<string, ExecutionPort | undefined>> = {};
  private closed = false;
  constructor(
    private readonly db: Storage,
    private readonly onFailure: (
      nodeId: string,
      error: unknown,
    ) => void = () => {},
  ) {
    this.store = new SQLiteCheckoutProviderVerificationStore(db);
    this.verification = new InventoryCheckoutProviderVerification(this.store);
  }
  bindProviders(
    providers: Readonly<Record<string, ExecutionPort | undefined>>,
  ): void {
    this.providers = providers;
  }
  /** Uses the existing observation wake, not a new global poll or barrier. */
  async observation(): Promise<void> {
    if (this.closed) return;
    const modes = Object.keys(this.providers).filter((mode) =>
      hasVerifier(this.providers[mode]),
    );
    if (!modes.length) return;
    const rows = await this.db.all<{ id: string; backend_kind: string }>(
      `SELECT n.id,n.backend_kind FROM nodes n
         JOIN provider_connections c ON c.id=n.provider_connection_id
         JOIN installations i ON i.singleton=1
         WHERE n.admission<>'draining' AND n.observed_health='healthy'
         AND n.backend_kind IN (${modes.map(() => "?").join(",")})
         AND (json_type(n.capabilities_json,'$.checkoutProviderRegistration') IS NOT 'object'
         OR json_extract(n.capabilities_json,'$.checkoutProviderRegistration.identityAuthorityId') IS NOT i.installation_id
         OR json_extract(n.capabilities_json,'$.checkoutProviderRegistration.runtimeIdentityId') IS NOT n.runtime_identity_id
         OR json_extract(n.capabilities_json,'$.checkoutProviderRegistration.connectionRevisionId') IS NOT c.current_revision_id)`,
      modes,
    );
    for (const { id, backend_kind } of rows) {
      const provider = this.providers[backend_kind];
      if (this.closed || this.pending.has(id) || !hasVerifier(provider))
        continue;
      const running = (async () => {
        const target = await this.store.target(id);
        if (this.closed || !target || target.registration) return;
        await this.verification.verify(
          id,
          provider.verifyCheckoutCapabilities.bind(provider),
        );
      })()
        .catch((error) => this.onFailure(id, error))
        .finally(() => this.pending.delete(id));
      this.pending.set(id, running);
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(this.pending.values());
  }
}
