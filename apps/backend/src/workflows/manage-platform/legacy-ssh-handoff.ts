import { randomUUID } from "node:crypto";
import ssh2 from "ssh2";
import {
  LegacySshHandoffDeviceReceiptSchema,
  LegacySshHandoffDeviceRequestSchema,
} from "@hitchlet/contracts/admin";
import {
  enrollmentManagementKey,
  hostEnrollmentSecretRef,
} from "@hitchlet/inventory";
import type { SecretStore } from "@hitchlet/identity/secrets";
import type {
  SQLiteLegacySshHandoffStore,
  SQLiteHostRetirementStore,
} from "@hitchlet/sqlite/inventory";
import type { DeviceChannels } from "../../bootstrap/device-channels.js";

/** Removes the original scoped SSH grant once the replacement device has taken over. */
export class LegacySshHandoff {
  constructor(
    private readonly store: SQLiteLegacySshHandoffStore,
    private readonly host: Pick<SQLiteHostRetirementStore, "credentials">,
    private readonly channels: Pick<DeviceChannels, "call">,
    private readonly secrets: SecretStore,
    private readonly closeSessions: (key: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  async reconcile() {
    const settled = await Promise.allSettled(
      (await this.store.due(this.now())).map(({ id }) => this.clear(id)),
    );
    const failures = settled.flatMap((item) =>
      item.status === "rejected" ? [item.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(failures, "Legacy SSH handoff reconciliation");
  }

  private async clear(id: string) {
    const owner = randomUUID();
    const task = await this.store.claim(id, owner, this.now());
    if (!task) return;
    let phase: Parameters<SQLiteLegacySshHandoffStore["finish"]>[3] = "waiting";
    try {
      const grants =
        task.grants ?? (await this.grants(task.legacyEnrollmentId));
      if (!grants.keys.length) return;
      if (!task.grants && !(await this.store.saveGrants(id, owner, grants)))
        return;
      const result = task.deviceRetired
        ? { phase: "manual_cleanup" as const }
        : await this.channels
            .call(
              task.deviceEnrollmentId,
              (streamId) => ({ type: "host.legacy_ssh_cleanup", id: streamId }),
              AbortSignal.timeout(30_000),
              {
                request: LegacySshHandoffDeviceRequestSchema.parse({
                  installationId: task.installationId,
                  operationId: id,
                  identity: task.identity,
                  account: task.account,
                  publicKeys: grants.keys,
                }),
                maxBytes: 4096,
                decode: (value) =>
                  LegacySshHandoffDeviceReceiptSchema.parse(value),
                cleanup: true,
              },
            )
            .catch(() => undefined);
      if (!result || result.phase === "waiting") return;
      for (const ref of grants.refs) {
        const key = await this.secrets
          .get(ref)
          .then(enrollmentManagementKey)
          .catch(() => undefined);
        if (key) this.closeSessions(key);
        await this.secrets.remove(ref);
      }
      phase = result.phase;
    } finally {
      await this.store.finish(id, owner, this.now(), phase);
    }
  }

  private async grants(enrollmentId: string) {
    const refs = [
      ...new Set([
        hostEnrollmentSecretRef(enrollmentId),
        ...(await this.host.credentials(enrollmentId)),
      ]),
    ];
    const keys = new Set<string>();
    for (const ref of refs) {
      const secret = await this.secrets.get(ref).catch((error: unknown) => {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
          return undefined;
        throw error;
      });
      if (secret === undefined) continue;
      const parsed = ssh2.utils.parseKey(enrollmentManagementKey(secret));
      if (parsed instanceof Error || parsed.type !== "ssh-ed25519")
        throw new Error("Cannot reconstruct an enrollment's SSH grant");
      keys.add("ssh-ed25519 " + parsed.getPublicSSH().toString("base64"));
    }
    return { keys: [...keys], refs };
  }
}
