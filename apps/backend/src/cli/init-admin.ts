import { openStorage } from "@hitchlet/sqlite";
import { initializeAdminLedger } from "@hitchlet/sqlite/administration";

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("Set DATA_DIR");
const db = await openStorage(dataDir);
try {
  const token = await initializeAdminLedger(db);
  process.stdout.write(`${token}\n`);
} finally {
  await db.close();
}
