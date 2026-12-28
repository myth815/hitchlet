import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import {
  DockerDesktopArchitectureSchema,
  DockerDesktopArtifactSchema,
  DockerDesktopPlatformSchema,
  type EngineDeploymentTarget,
} from "@hitchlet/contracts/admin";
import type { z } from "zod";

export class DockerDesktopAssets {
  constructor(private readonly directory: string) {}

  async release(target: Pick<EngineDeploymentTarget, "os" | "architecture">) {
    const os = DockerDesktopPlatformSchema.safeParse(target.os);
    const arch = DockerDesktopArchitectureSchema.safeParse(target.architecture);
    if (!os.success || !arch.success) return;
    const manifest = join(this.directory, os.data, arch.data, "release.json");
    const metadata = await stat(manifest).catch(missing);
    if (!metadata) return;
    if (!metadata.isFile() || metadata.size > 8192)
      throw new Error("Invalid Docker Desktop release manifest");
    const artifact = DockerDesktopArtifactSchema.parse(
      JSON.parse(await readFile(manifest, "utf8")),
    );
    const path = this.path(os.data, arch.data, artifact.digest);
    const file = await stat(path).catch(missing);
    if (file?.isFile() && file.size === artifact.bytes) return artifact;
  }

  path(
    os: z.output<typeof DockerDesktopPlatformSchema>,
    architecture: z.output<typeof DockerDesktopArchitectureSchema>,
    digest: string,
  ): string {
    return join(
      this.directory,
      os,
      architecture,
      digest + (os === "windows" ? ".exe" : ".dmg"),
    );
  }

  async open(
    target: Pick<EngineDeploymentTarget, "os" | "architecture">,
    digest: string,
  ) {
    return createReadStream(
      this.path(
        DockerDesktopPlatformSchema.parse(target.os),
        DockerDesktopArchitectureSchema.parse(target.architecture),
        digest,
      ),
    );
  }
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}
