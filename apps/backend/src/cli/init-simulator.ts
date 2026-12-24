import { initializeSimulator } from "../bootstrap/storage.js";

const dataDir = process.env.DATA_DIR;
if (!dataDir)
  throw new Error("Set DATA_DIR to the explicit simulator database directory");
const seeded = await initializeSimulator(dataDir);
console.log(`Simulator initialized. Consumer ID: ${seeded.consumerId}`);
console.log(`Bearer token (shown once): ${seeded.consumerToken}`);
console.log(`Initial admin ID: ${seeded.adminId}`);
console.log(`Initial admin bearer token (shown once): ${seeded.adminToken}`);
console.log(`Image version: ${seeded.imageVersionId}`);
console.log(`Image alias: ${seeded.imageId}/latest`);
console.log(`Network profile: ${seeded.networkProfileId}`);
