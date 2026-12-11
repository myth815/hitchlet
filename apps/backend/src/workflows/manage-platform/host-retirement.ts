import { hostDesktopSecretRefs } from "../../bootstrap/local-secret-store.js";
import ssh2 from "ssh2";
import type {
  HostCleanupTarget,
  HostRetirementMode,
} from "@hitchlet/contracts/admin";
import {
  enrollmentManagementKey,
  HostEnrollmentError,
  hostEnrollmentSecretRef,
  type HostEnrollmentRecord,
} from "@hitchlet/inventory";
import type { SecretStore } from "@hitchlet/identity/secrets";
import {
  SQLiteHostRetirementStore,
  type SQLiteHostEnrollmentStore,
} from "@hitchlet/sqlite/inventory";

/** Drains managed machines without interrupting their outstanding cleanup transports. */
export class HostRetirementService {
  private readonly clearingCredentials = new Map<string, Promise<void>>();
  constructor(
    readonly store: SQLiteHostRetirementStore,
    private readonly enrollments: Pick<SQLiteHostEnrollmentStore, "find">,
    private readonly secrets: SecretStore,
    private readonly closeSessions: (privateKey: string) => void,
    private readonly cleanLocal?: (
      attachment: NonNullable<HostEnrollmentRecord["attachment"]>,
      privateKey: string,
      target: HostCleanupTarget,
      signal: AbortSignal,
    ) => Promise<boolean>,
  ) {}

  async request(
    machineId: string,
    mode: HostRetirementMode,
    actor: string,
    requestId: string,
  ) {
    const [record, before] = await Promise.all([
      this.enrollments.find(machineId, "machine"),
      this.store.read(machineId),
    ]);
    if (!record || !before) throw new HostEnrollmentError("not_found");
    if (before.state === "retired") return before;

    const refs = [
      ...new Set([
        ...(record.managementSecretRef ? [record.managementSecretRef] : []),
        hostEnrollmentSecretRef(record.id),
        ...(await this.store.credentials(record.id)),
      ]),
    ];
    const publicKeys: string[] = [];
    for (const ref of refs) {
      try {
        const secret = await this.secrets.get(ref);
        const key = ssh2.utils.parseKey(enrollmentManagementKey(secret));
        if (!(key instanceof Error) && key.type === "ssh-ed25519")
          publicKeys.push(
            "ssh-ed25519 " + key.getPublicSSH().toString("base64"),
          );
      } catch {
        // Missing or already retired credentials cannot delay deactivation.
      }
    }
    const desktopRefs = hostDesktopSecretRefs(record.id);
    await this.store.start({
      machineId,
      mode,
      actor,
      requestId,
      now: Date.now(),
      publicKeys: [...new Set(publicKeys)],
      secretRefs: [...refs, desktopRefs.password, desktopRefs.configured],
    });
    await this.finish(machineId);
    const result = await this.store.read(machineId);
    if (!result) throw new HostEnrollmentError("not_found");
    return result;
  }

  async reconcile(): Promise<void> {
    const errors: unknown[] = [];
    for (const id of await this.store.pending()) {
      try {
        await this.finish(id);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await this.store.resumeRecoveredNativeCleanup(Date.now());
    } catch (error) {
      errors.push(error);
    }
    if (errors.length)
      throw new AggregateError(errors, "Host retirement reconciliation");
  }

  private async finish(machineId: string): Promise<void> {
    const current = await this.store.read(machineId);
    if (current?.state === "draining" && current.mode === "normal")
      await this.store.cancelUndelivered(machineId, Date.now());
    await this.store.archive(machineId, Date.now());
    let finishing = this.clearingCredentials.get(machineId);
    if (!finishing) {
      finishing = this.clearCredentials(machineId).finally(() => {
        this.clearingCredentials.delete(machineId);
      });
      this.clearingCredentials.set(machineId, finishing);
    }
    await finishing;
  }

  private async clearCredentials(machineId: string): Promise<void> {
    const refs = await this.store.retiredCredentials(machineId);
    if (!refs) return;
    if (
      this.cleanLocal &&
      (await this.store.read(machineId))?.mode === "normal"
    ) {
      const [record, target] = await Promise.all([
        this.enrollments.find(machineId, "machine"),
        this.store.cleanupTarget(machineId),
      ]);
      if (record?.attachment && target) {
        const signal = AbortSignal.timeout(5_000);
        for (const ref of refs) {
          if (signal.aborted) break;
          try {
            const key = enrollmentManagementKey(await this.secrets.get(ref));
            if (await this.cleanLocal(record.attachment, key, target, signal))
              break;
          } catch {
            // Keep the archived local cleanup fallback when the host is unreachable.
          }
        }
      }
    }
    for (const ref of refs) {
      const material = await this.secrets.get(ref).catch(() => undefined);
      if (material) {
        try {
          this.closeSessions(enrollmentManagementKey(material));
        } catch {
          /* Invalid credentials do not back an authenticated SSH session. */
        }
      }
      await this.secrets.remove(ref);
    }
    await this.store.credentialsRemoved(machineId, Date.now());
  }
}
