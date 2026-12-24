import { readFile } from "node:fs/promises";
import { RecoveryControlPlanSchema } from "@hitchlet/contracts/internal";
import { offlineRecovery } from "../bootstrap/storage.js";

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
  const result = await offlineRecovery.restore({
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
  const revised = await offlineRecovery.stageDockerCredential(
    dataDir,
    keyFile,
    revisionId,
    newSecretRef,
  );
  process.stdout.write(JSON.stringify(revised) + "\n");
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
  );
  await offlineRecovery.takeover(dataDir, keyFile, plan);
  process.stdout.write(
    "External control reacquired; restart in isolated reconciliation mode. Admission still closed.\n",
  );
} else throw new Error("Use recovery-cli.js restore|stage-docker-ssh|takeover");
