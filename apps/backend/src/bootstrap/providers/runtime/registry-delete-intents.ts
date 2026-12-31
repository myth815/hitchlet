import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import type { Storage } from "@hitchlet/sqlite";
import type { RegistryReclaimGrant } from "./registry-manifest-reclaim.js";
const json = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );

/** One durable uncertain-root fence per original B grant, never a consumer credential. */
export class RegistryDeleteIntents {
  constructor(private readonly db: Storage) {}
  async assertAvailable(physicalIds: readonly string[]): Promise<void> {
    if (!physicalIds.length) return;
    if (
      await this.db.get(
        `SELECT 1 FROM checkout_storage_registry_delete_intents i JOIN checkout_storage_registry_reclaim_grants g ON g.owner_id=i.owner_id AND g.grant_id=i.grant_id
      WHERE g.proof_json IS NULL AND i.physical_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
        [JSON.stringify(physicalIds)],
      )
    )
      throw new CheckoutStorageError(
        "storage_unavailable",
        "registry_delete_readback_pending",
      );
  }
  async begin(grant: RegistryReclaimGrant): Promise<boolean> {
    const value = json(grant);
    const result = await this.db.run(
      `INSERT INTO checkout_storage_registry_delete_intents(owner_id,grant_id,physical_id,digest,grant_json)
      SELECT g.owner_id,g.grant_id,g.physical_id,g.digest,g.grant_json FROM checkout_storage_registry_reclaim_grants g
      WHERE g.owner_id=? AND g.grant_id=? AND g.physical_id=? AND g.digest=? AND g.grant_json=? AND g.proof_json IS NULL
        AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_delete_intents i JOIN checkout_storage_registry_reclaim_grants r ON r.owner_id=i.owner_id AND r.grant_id=i.grant_id
          WHERE i.physical_id=g.physical_id AND r.proof_json IS NULL)
      ON CONFLICT DO NOTHING`,
      [
        grant.ownerId,
        grant.grantId,
        grant.physicalId,
        grant.root.digest,
        value,
      ],
    );
    return result.changes === 1n;
  }
  /** A verified 404 still needs a fence until B records its exact receipt. */
  async holdAbsence(grant: RegistryReclaimGrant): Promise<boolean> {
    if (await this.begin(grant)) return true;
    return !!(await this.db.get(
      `SELECT 1 FROM checkout_storage_registry_delete_intents i JOIN checkout_storage_registry_reclaim_grants g ON g.owner_id=i.owner_id AND g.grant_id=i.grant_id
      WHERE i.owner_id=? AND i.grant_id=? AND i.physical_id=? AND i.digest=? AND i.grant_json=? AND g.grant_json=i.grant_json AND g.proof_json IS NULL`,
      [
        grant.ownerId,
        grant.grantId,
        grant.physicalId,
        grant.root.digest,
        json(grant),
      ],
    ));
  }
  async reject(grant: RegistryReclaimGrant): Promise<void> {
    await this.db.run(
      "DELETE FROM checkout_storage_registry_delete_intents WHERE owner_id=? AND grant_id=? AND physical_id=? AND digest=? AND grant_json=?",
      [
        grant.ownerId,
        grant.grantId,
        grant.physicalId,
        grant.root.digest,
        json(grant),
      ],
    );
  }
}
