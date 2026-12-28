import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { DeviceDialAddressSchema } from "@hitchlet/contracts/admin";
import type {
  DeviceDialTarget,
  DeviceTargetStore,
} from "@hitchlet/device-session";
import { z } from "zod";
const storedTargets = DeviceDialAddressSchema.omit({
  direction: true,
  status: true,
})
  .extend({
    binding: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    ssh: z
      .object({
        host: z.string().min(1).max(253),
        port: z.number().int().min(1).max(65535),
        fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((target) => new URL(target.origin).protocol === "https:")
  .array();

/** Private deployment configuration. Enrollment and live inventory remain in the ledger. */
export class FileDeviceTargets implements DeviceTargetStore {
  constructor(private readonly path: string) {}
  async load(): Promise<DeviceDialTarget[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error("Invalid JSON in device targets file");
    }
    const result = storedTargets.safeParse(value);
    if (!result.success)
      throw new Error(
        "Invalid device targets file: expected identity, origin and binding",
      );
    return result.data.map((target) => ({
      ...target,
      origin: new URL(target.origin).origin,
    }));
  }
  async save(targets: readonly DeviceDialTarget[]): Promise<void> {
    const temporary = this.path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, JSON.stringify(targets, null, 2) + "\n", {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      await rename(temporary, this.path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
