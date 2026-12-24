import type { RecoveryControlPlan } from "@hitchlet/contracts/internal";
import { openStorage } from "@hitchlet/sqlite";
import {
  SQLiteRecoveryStore,
  restoreLedger,
} from "@hitchlet/sqlite/maintenance";
import {
  SQLiteProviderConnectionStore,
  SQLiteRuntimeBindings,
} from "@hitchlet/sqlite/execution";
import { LocalSecretStore } from "../local-secret-store.js";
import { DockerSshConnections } from "../providers/runtime/docker-connections.js";
import { recoveryControlVerifier } from "../providers/runtime/recovery-control.js";
import {
  acceptRecoveryControls,
  restoreBackup,
} from "../../workflows/maintain-controller/controller-recovery.js";

/** Offline recovery actions on a stopped Controller's isolated ledger. */
export const offlineRecovery = {
  restore: (input: Parameters<typeof restoreBackup>[0]) =>
    restoreBackup(input, restoreLedger, LocalSecretStore.open),
  async stageDockerCredential(
    dataDir: string,
    keyFile: string,
    revisionId: string,
    newSecretRef: string,
  ) {
    const storage = await openStorage(dataDir);
    try {
      const secrets = await LocalSecretStore.open(dataDir, keyFile);
      const connections = new DockerSshConnections(
        new SQLiteProviderConnectionStore(storage),
        new SQLiteRuntimeBindings(storage),
        secrets,
      );
      return await connections.stageRecoveryCredential(
        revisionId,
        newSecretRef,
      );
    } finally {
      await storage.close();
    }
  },
  async takeover(dataDir: string, keyFile: string, plan: RecoveryControlPlan) {
    const storage = await openStorage(dataDir);
    try {
      const secrets = await LocalSecretStore.open(dataDir, keyFile);
      const bindings = new SQLiteRuntimeBindings(storage);
      const connections = new DockerSshConnections(
        new SQLiteProviderConnectionStore(storage),
        bindings,
        secrets,
      );
      await acceptRecoveryControls(
        new SQLiteRecoveryStore(storage),
        plan,
        recoveryControlVerifier(bindings, secrets, connections),
      );
    } finally {
      await storage.close();
    }
  },
};
