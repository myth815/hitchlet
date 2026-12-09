import { readFile } from "node:fs/promises";
import {
  restoreBackup,
  acceptRecoveryControls,
  RecoveryControlPlanSchema,
} from "../workflows/maintain-controller/controller-recovery.js";
import { LocalSecretStore } from "../bootstrap/local-secret-store.js";
import { openStorage } from "@hitchlet/sqlite";
import { DockerSshConnections } from "../bootstrap/providers/runtime/docker-connections.js";
import { recoveryControlVerifier } from "../bootstrap/providers/runtime/recovery-control.js";

// Offline operational commands deliberately have no HTTP database-replacement equivalent.
const mode = process.argv[2];
if (mode === "restore") {
  const backupFile = process.env.BACKUP_FILE,
    destination = process.env.RESTORE_DATA_DIR;
  if (
    !backupFile ||
    !destination ||
    process.env.OLD_CONTROLLER_STOPPED !== "true"
  )
    throw new Error(
      "Set BACKUP_FILE, empty RESTORE_DATA_DIR and OLD_CONTROLLER_STOPPED=true after stopping the old controller",
    );
  const result = await restoreBackup({
    backupFile,
    destination,
    oldControllerStopped: true,
    ...(process.env.RESTORE_SECRETS_DIR
      ? { encryptedSecretsDir: process.env.RESTORE_SECRETS_DIR }
      : {}),
    ...(process.env.HITCHLET_SECRET_KEY_FILE
      ? { masterKeyFile: process.env.HITCHLET_SECRET_KEY_FILE }
      : {}),
  });
  process.stdout.write(JSON.stringify(result) + "\n");
} else if (mode === "stage-docker-ssh") {
  const dataDir = process.env.DATA_DIR;
  const keyFile = process.env.HITCHLET_SECRET_KEY_FILE;
  const [, , , revisionId, newSecretRef] = process.argv;
  if (
    !dataDir ||
    !keyFile ||
    !revisionId ||
    !newSecretRef ||
    process.env.OLD_CONTROLLER_STOPPED !== "true"
  )
    throw new Error(
      "Stop the restored Controller, set DATA_DIR, HITCHLET_SECRET_KEY_FILE and OLD_CONTROLLER_STOPPED=true, and supply the old revision and new secret reference",
    );
  const db = await openStorage(dataDir);
  try {
    const secrets = await LocalSecretStore.open(dataDir, keyFile);
    const revised = await new DockerSshConnections(
      db,
      secrets,
    ).stageRecoveryCredential(revisionId, newSecretRef);
    process.stdout.write(JSON.stringify(revised) + "\n");
  } finally {
    await db.close();
  }
} else if (mode === "takeover") {
  const dataDir = process.env.DATA_DIR,
    keyFile = process.env.HITCHLET_SECRET_KEY_FILE,
    planFile = process.env.CONTROL_TAKEOVER_FILE;
  if (!dataDir || !keyFile || !planFile)
    throw new Error(
      "Set DATA_DIR, separate HITCHLET_SECRET_KEY_FILE and CONTROL_TAKEOVER_FILE; stop the restored controller first",
    );
  const plan = RecoveryControlPlanSchema.parse(
      JSON.parse(await readFile(planFile, "utf8")),
    ),
    db = await openStorage(dataDir);
  try {
    const secrets = await LocalSecretStore.open(dataDir, keyFile);
    await acceptRecoveryControls(
      db,
      plan,
      recoveryControlVerifier(db, secrets),
    );
    process.stdout.write(
      "External control reacquired; restart in isolated reconciliation mode. Admission still closed.\n",
    );
  } finally {
    await db.close();
  }
} else throw new Error("Use recovery-cli.js restore|stage-docker-ssh|takeover");
