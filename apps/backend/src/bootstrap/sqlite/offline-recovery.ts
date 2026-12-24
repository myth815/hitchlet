import type { RecoveryControlPlan } from "@hitchlet/contracts/internal";
import { openStorage } from "@hitchlet/sqlite";
import { LocalSecretStore } from "../local-secret-store.js";
import { DockerSshConnections } from "../providers/runtime/docker-connections.js";
import { recoveryControlVerifier } from "../providers/runtime/recovery-control.js";
import {
  acceptRecoveryControls,
  restoreBackup,
} from "../../workflows/maintain-controller/controller-recovery.js";

/** Offline recovery actions on a stopped Controller's isolated ledger. */
export const offlineRecovery = {
  restore: restoreBackup,
  async stageDockerCredential(
    dataDir: string,
    keyFile: string,
    revisionId: string,
    newSecretRef: string,
  ) {
    const storage = await openStorage(dataDir);
    try {
      const secrets = await LocalSecretStore.open(dataDir, keyFile);
      return await new DockerSshConnections(
        storage,
        secrets,
      ).stageRecoveryCredential(revisionId, newSecretRef);
    } finally {
      await storage.close();
    }
  },
  async takeover(dataDir: string, keyFile: string, plan: RecoveryControlPlan) {
    const storage = await openStorage(dataDir);
    try {
      const secrets = await LocalSecretStore.open(dataDir, keyFile);
      await acceptRecoveryControls(
        storage,
        plan,
        recoveryControlVerifier(storage, secrets),
      );
    } finally {
      await storage.close();
    }
  },
};
