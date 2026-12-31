import { expect, it } from "vitest";
import { utils } from "ssh2";
import { createSshHostKeys } from "../src/ssh-readiness.js";
it("generates actual distinct OpenSSH host keys for each new allocation", () => {
  const first = createSshHostKeys(),
    second = createSshHostKeys();
  expect(first.map((k) => k.name)).toEqual([
    "ssh_host_ed25519_key",
    "ssh_host_ecdsa_key",
    "ssh_host_rsa_key",
  ]);
  for (const [i, key] of first.entries()) {
    const parsed = utils.parseKey(key.private);
    expect(parsed).not.toBeInstanceOf(Error);
    expect(key.public).not.toBe(second[i]!.public);
  }
});
