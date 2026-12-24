import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
const source = resolve("src/migrations/001-initial.sql");
const target = resolve("dist/migrations/001-initial.sql");
await mkdir(resolve("dist/migrations"), { recursive: true });
await copyFile(source, target);
