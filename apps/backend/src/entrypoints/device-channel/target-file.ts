import { randomUUID, X509Certificate } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import {
  DeviceCredentialSchema,
  DeviceCertificateSchema,
  DeviceDialAddressSchema,
} from "@hitchlet/contracts/admin";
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
    credential: DeviceCredentialSchema,
    certificate: DeviceCertificateSchema.optional(),
    ssh: z
      .object({
        host: z.string().min(1).max(253),
        port: z.number().int().min(1).max(65535),
        fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u),
      })
      .strict()
      .optional(),
  })
  .refine((target) => {
    if (!target.certificate) return true;
    try {
      return (
        new URL(target.origin).protocol === "https:" &&
        !new X509Certificate(target.certificate).ca
      );
    } catch {
      return false;
    }
  })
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
        "Invalid device targets file: expected identity, origin and credential",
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
