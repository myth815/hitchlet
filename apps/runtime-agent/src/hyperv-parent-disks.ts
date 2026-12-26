import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

type Check = {
  version: string;
  result: Promise<boolean>;
  verified: boolean;
};

/** A changed Windows parent ctime needs byte evidence, even when mtime is unchanged. */
export class HyperVParentChecks {
  private readonly checks = new Map<string, Check>();

  async matches(
    path: string,
    sha256: string,
    observed: string,
    readIdentity: () => Promise<string>,
    wait: boolean,
  ): Promise<boolean> {
    const version = sha256 + ":" + observed;
    let check = this.checks.get(path);
    if (!check || check.version !== version) {
      const verify = async () => {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path)) hash.update(chunk);
        return (
          hash.digest("hex") === sha256 && (await readIdentity()) === observed
        );
      };
      const pending: Check = {
        version,
        verified: false,
        result: verify().then(
          (verified) => {
            pending.verified = verified && this.checks.get(path) === pending;
            return pending.verified;
          },
          () => {
            // A temporarily locked parent can be checked again on the next read.
            if (this.checks.get(path) === pending) this.checks.delete(path);
            return false;
          },
        ),
      };
      this.checks.set(path, pending);
      check = pending;
    }
    // Inventory polling must not wait for a multi-gigabyte disk scan.
    return wait ? check.result : check.verified;
  }
}
