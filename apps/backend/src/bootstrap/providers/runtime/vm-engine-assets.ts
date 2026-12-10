import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  VmEngineAssetsSchema,
  type VmEngineAssets as Assets,
  type VmEngineProvider,
} from "@hitchlet/contracts/admin";

/** Reads published, content-addressed device release files from the Controller. */
export class VmEngineAssets {
  constructor(private readonly directory: string) {}

  async release(provider: VmEngineProvider): Promise<Assets | undefined> {
    const path = join(this.directory, provider, "release.json");
    const metadata = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!metadata) return;
    if (!metadata.isFile() || metadata.size > 8192)
      throw new Error("Invalid VM engine asset manifest");
    const release = VmEngineAssetsSchema.parse(
      JSON.parse(await readFile(path, "utf8")),
    );
    if (provider === "hyperv" && release.tart)
      throw new Error("The Hyper-V release cannot contain a Tart executable");
    return release;
  }

  async open(
    provider: VmEngineProvider,
    digest: string,
    kind: "runtime" | "tart",
  ) {
    const handle = await open(
      join(
        this.directory,
        provider,
        digest + (kind === "runtime" ? ".tar.gz" : ".tart"),
      ),
      "r",
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!handle) return;
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile()) {
        await handle.close();
        return;
      }
      return { bytes: metadata.size, stream: handle.createReadStream() };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
}
