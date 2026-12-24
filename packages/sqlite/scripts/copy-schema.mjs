import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
const source = resolve("src/schema.sql");
const target = resolve("dist/schema.sql");
await copyFile(source, target);
