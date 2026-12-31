import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
const source = resolve("src/schema.sql");
const target = resolve("dist/schema.sql");
await copyFile(source, target);

await copyFile(
  resolve("src/managed-networks.sql"),
  resolve("dist/managed-networks.sql"),
);

await copyFile(
  resolve("src/project-workspaces.sql"),
  resolve("dist/project-workspaces.sql"),
);

await copyFile(
  resolve("src/network-admission.sql"),
  resolve("dist/network-admission.sql"),
);

await copyFile(
  resolve("src/project-endpoints.sql"),
  resolve("dist/project-endpoints.sql"),
);

await copyFile(
  resolve("src/checkout-storage.sql"),
  resolve("dist/checkout-storage.sql"),
);

await copyFile(
  resolve("src/checkout-storage-bindings.sql"),
  resolve("dist/checkout-storage-bindings.sql"),
);

await copyFile(
  resolve("src/checkout-storage-archive.sql"),
  resolve("dist/checkout-storage-archive.sql"),
);

await copyFile(
  resolve("src/checkout-system-lineage.sql"),
  resolve("dist/checkout-system-lineage.sql"),
);

await copyFile(
  resolve("src/checkout-storage-registry-reclaim.sql"),
  resolve("dist/checkout-storage-registry-reclaim.sql"),
);

await copyFile(
  resolve("src/checkout-storage-local-eviction.sql"),
  resolve("dist/checkout-storage-local-eviction.sql"),
);

await copyFile(
  resolve("src/checkout-storage-registry-delete-intents.sql"),
  resolve("dist/checkout-storage-registry-delete-intents.sql"),
);
await copyFile(
  resolve("src/checkout-storage-staging.sql"),
  resolve("dist/checkout-storage-staging.sql"),
);

await copyFile(
  resolve("src/checkout-storage-vm-archive-lineage.sql"),
  resolve("dist/checkout-storage-vm-archive-lineage.sql"),
);
