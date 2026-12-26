import { initializeAdmin } from "../bootstrap/storage.js";

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("Set DATA_DIR");
const consumerId = await initializeAdmin(dataDir);
process.stdout.write(`${consumerId}\n`);
