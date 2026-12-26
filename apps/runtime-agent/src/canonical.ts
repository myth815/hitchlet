import { createHash, timingSafeEqual } from "node:crypto";
import { canonicalJson as canonical } from "@hitchlet/contracts/internal";

export { canonical };

export function hash(value: unknown): string {
  return (
    "sha256:" + createHash("sha256").update(canonical(value)).digest("hex")
  );
}

export function equalSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
