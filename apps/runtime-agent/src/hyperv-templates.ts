import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { z } from "zod";
import {
  hyperVTemplateProofSchema,
  hyperVVhdxLayerSchema,
  type HyperVTemplateProof,
  type HyperVVhdxLayer,
} from "@hitchlet/contracts/internal";
const descriptorSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    exportRoot: z.string().refine(isAbsolute),
    configRelativePath: z.string().min(1),
    guestOs: z.enum(["windows", "linux"]),
    generation: z.union([z.literal(1), z.literal(2)]),
    expectedDigest: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
const fileSchema = z
  .object({
    path: z.string(),
    size: z.string(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    dev: z.string(),
    ino: z.string(),
    mtimeNs: z.string(),
    ctimeNs: z.string(),
  })
  .strict();
const recordSchema = z
  .object({
    namespace: z.string().uuid(),
    root: z.string(),
    rootDev: z.string(),
    rootIno: z.string(),
    proof: hyperVTemplateProofSchema,
    files: z.array(fileSchema).min(2),
  })
  .strict();
type FileProof = z.infer<typeof fileSchema>;
type FileIdentity = Omit<FileProof, "path" | "sha256">;
const canonical = (value: unknown) => JSON.stringify(value);
async function regularFiles(root: string): Promise<string[]> {
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw Error("Hyper-V export root must be a normal directory");
  const result: string[] = [];
  async function visit(directory: string) {
    for (const e of await readdir(directory, { withFileTypes: true })) {
      const p = join(directory, e.name);
      if (e.isSymbolicLink())
        throw Error("Hyper-V export links are unsupported");
      if (e.isDirectory()) await visit(p);
      else if (e.isFile()) result.push(relative(root, p));
      else throw Error("Hyper-V export contains a non-file entry");
    }
  }
  await visit(root);
  return result.sort();
}
async function fileIdentity(path: string, requireReadOnly = false) {
  const s = await lstat(path, { bigint: true });
  if (!s.isFile() || s.isSymbolicLink())
    throw Error("Hyper-V template file changed");
  if (requireReadOnly && /\.vhdx$/i.test(path) && (s.mode & 0o222n) !== 0n)
    throw Error(
      "Seal the stopped export VHDX files read-only before registration",
    );
  return {
    size: String(s.size),
    dev: String(s.dev),
    ino: String(s.ino),
    mtimeNs: String(s.mtimeNs),
    ctimeNs: String(s.ctimeNs),
  };
}
async function hashFile(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
/** Stream all files once at explicit seal time, not on the ticket's critical path. */
export async function hashHyperVExport(
  root: string,
  requireReadOnly = false,
): Promise<FileProof[]> {
  const paths = await regularFiles(root),
    out: FileProof[] = [];
  for (const path of paths) {
    const full = join(root, path);
    const before = await fileIdentity(full, requireReadOnly);
    const sha256 = await hashFile(full);
    const after = await fileIdentity(full, requireReadOnly);
    if (canonical(before) !== canonical(after))
      throw Error("Hyper-V export changed while sealing");
    out.push({ path, ...before, sha256 });
  }
  if (canonical(paths) !== canonical(await regularFiles(root)))
    throw Error("Hyper-V export changed while sealing");
  return out;
}
/** A portable digest over the logical template and all relative files. */
export function hyperVExportDigest(
  proof: {
    name: string;
    template: Pick<
      HyperVTemplateProof["template"],
      "guestOs" | "architecture" | "generation"
    >;
  },
  files: FileProof[],
) {
  return (
    "sha256:" +
    createHash("sha256")
      .update(
        canonical({
          name: proof.name,
          guestOs: proof.template.guestOs,
          architecture: proof.template.architecture,
          generation: proof.template.generation,
          files: files.map((f) => ({
            path: f.path.split(sep).join("/"),
            size: f.size,
            sha256: f.sha256,
          })),
        }),
      )
      .digest("hex")
  );
}
export class HyperVTemplateRegistry {
  private readonly checkoutSystems = new Map<
    string,
    {
      seal: string;
      observation: Promise<HyperVVhdxLayer | undefined>;
    }
  >();

  private readonly linuxParentChecks = new Map<
    string,
    { revision: string; verified: Promise<boolean> }
  >();

  constructor(
    private readonly directory: string,
    private readonly namespace: string,
    private readonly discoverCheckoutSystem?: (
      source: Readonly<{
        configPath: string;
        diskPath: string;
      }>,
    ) => Promise<unknown>,
  ) {}
  async seal(raw: unknown, inspectOnly = false): Promise<HyperVTemplateProof> {
    const d = descriptorSchema.parse(raw),
      root = resolve(d.exportRoot),
      config = resolve(root, d.configRelativePath);
    if (
      !config.startsWith(root + sep) ||
      !config.toLowerCase().endsWith(".vmcx")
    )
      throw Error(
        "Template config must be within its self-contained stopped export",
      );
    const files = await hashHyperVExport(
        root,
        d.guestOs === "windows" && !inspectOnly,
      ),
      entry = files.find((f) => f.path === relative(root, config));
    if (!entry || !files.some((f) => f.path.toLowerCase().endsWith(".vhdx")))
      throw Error("Hyper-V export needs config and full VHDX payload");
    // The existing export digest covers the file tree. For transport the
    // selected VM must be unambiguous without changing previously sealed IDs.
    if (
      (inspectOnly || d.expectedDigest) &&
      files.filter((f) => f.path.toLowerCase().endsWith(".vmcx")).length !== 1
    )
      throw Error("Portable Hyper-V export must identify a single VM config");
    // Operators export a stopped, self-contained VM. External parent disks and
    // running/saved export semantics are not supported by this first recipe.
    const parentDisks = files
      .filter((f) => f.path.toLowerCase().endsWith(".vhdx"))
      .map((f) => join(root, f.path));
    if (
      d.guestOs === "windows" &&
      files.some((f) => /\.(avhdx?|vhd)$/i.test(f.path))
    )
      throw Error("Windows template needs full, standalone VHDX disks");
    const base = {
      name: d.name,
      template: {
        configPath: config,
        ...(d.guestOs === "windows" ? { parentDisks } : {}),
        configSha256: entry.sha256,
        guestOs: d.guestOs,
        architecture: "amd64" as const,
        generation: d.generation,
      },
    };
    const proof = hyperVTemplateProofSchema.parse({
      ...base,
      artifactDigest: hyperVExportDigest(base, files),
      proofKind: "sealed_export_bundle_v1",
      sealedAt: new Date().toISOString(),
    });
    if (d.expectedDigest && d.expectedDigest !== proof.artifactDigest)
      throw Error("Hyper-V template export digest mismatch");
    if (inspectOnly) return proof;
    const info = await stat(root, { bigint: true });
    const record = recordSchema.parse({
      namespace: this.namespace,
      root,
      rootDev: String(info.dev),
      rootIno: String(info.ino),
      proof,
      files,
    });
    await mkdir(this.directory, { recursive: true });
    const target = join(this.directory, d.name + ".json"),
      temporary = target + "." + process.pid + ".tmp";
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(canonical(record) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    if (d.expectedDigest) {
      try {
        await link(temporary, target);
      } finally {
        await unlink(temporary);
      }
    } else {
      await rename(temporary, target);
    }
    return proof;
  }
  async facts(): Promise<HyperVTemplateProof[]> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const result: HyperVTemplateProof[] = [];
    for (const name of names.filter((n) =>
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.json$/.test(n),
    )) {
      try {
        const r = recordSchema.parse(
          JSON.parse(await readFile(join(this.directory, name), "utf8")),
        );
        if (
          r.namespace !== this.namespace ||
          name !== r.proof.name + ".json" ||
          hyperVExportDigest(r.proof, r.files) !== r.proof.artifactDigest
        )
          continue;
        const rootInfo = await lstat(r.root, { bigint: true });
        if (
          !rootInfo.isDirectory() ||
          rootInfo.isSymbolicLink() ||
          String(rootInfo.dev) !== r.rootDev ||
          String(rootInfo.ino) !== r.rootIno
        )
          continue;
        if (
          canonical(await regularFiles(r.root)) !==
          canonical(r.files.map((f) => f.path))
        )
          continue;
        const config = resolve(r.proof.template.configPath),
          configEntry = r.files.find(
            (f) => f.path === relative(r.root, config),
          );
        if (
          !config.startsWith(r.root + sep) ||
          !configEntry ||
          configEntry.sha256 !== r.proof.template.configSha256
        )
          continue;
        let same = true;
        for (const f of r.files) {
          const { path, sha256, ...expected } = f;
          const windows = r.proof.template.guestOs === "windows";
          const full = join(r.root, path);
          const current = await fileIdentity(full, windows);
          // A Windows Hyper-V attachment can update a read-only parent's ACL.
          const ctimeDrift =
            process.platform === "win32" &&
            /\.vhdx$/i.test(path) &&
            current.ctimeNs !== expected.ctimeNs;
          const comparable = ctimeDrift
            ? { ...current, ctimeNs: expected.ctimeNs }
            : current;
          if (
            canonical(comparable) !== canonical(expected) ||
            (ctimeDrift &&
              !windows &&
              !(await this.verifyReadonlyLinuxParent(full, current, sha256)))
          ) {
            same = false;
            break;
          }
        }
        if (same) {
          const disks = r.files.filter((f) =>
            f.path.toLowerCase().endsWith(".vhdx"),
          );
          const parentDisks = disks.map((f) => join(r.root, f.path));
          const checkoutSystem = await this.checkoutSystem(r, config, disks);
          const checkoutSystemSizeBytes = Number(disks[0]?.size);
          const {
            checkoutSystem: _,
            checkoutSystemSizeBytes: __,
            ...sealed
          } = r.proof;
          // Derive native paths only from the verified, namespace-bound export.
          result.push({
            ...sealed,
            ...(checkoutSystem ? { checkoutSystem } : {}),
            ...(checkoutSystem &&
            Number.isSafeInteger(checkoutSystemSizeBytes) &&
            checkoutSystemSizeBytes > 0
              ? { checkoutSystemSizeBytes }
              : {}),
            template: {
              ...r.proof.template,
              ...(r.proof.template.guestOs === "windows"
                ? { parentDisks }
                : {}),
            },
          });
        }
      } catch {
        /* An unavailable/changed sealed export is omitted, never silently resealed. */
      }
    }
    return result;
  }

  private async verifyReadonlyLinuxParent(
    path: string,
    identity: FileIdentity,
    sha256: string,
  ) {
    const unchanged = async () =>
      canonical(await fileIdentity(path, true)) === canonical(identity);
    if (!(await unchanged())) return false;
    const revision = canonical([identity, sha256]);
    const cached = this.linuxParentChecks.get(path);
    if (cached?.revision === revision) return cached.verified;
    const verified = (async () =>
      (await hashFile(path)) === sha256 && (await unchanged()))();
    const entry = { revision, verified };
    this.linuxParentChecks.set(path, entry);
    try {
      return await verified;
    } catch {
      if (this.linuxParentChecks.get(path) === entry)
        this.linuxParentChecks.delete(path);
      return false;
    }
  }

  private async checkoutSystem(
    record: z.infer<typeof recordSchema>,
    configPath: string,
    disks: FileProof[],
  ) {
    const file = disks[0];
    const discover = this.discoverCheckoutSystem;
    if (
      !discover ||
      record.proof.template.generation !== 2 ||
      !file ||
      disks.length !== 1 ||
      record.files.some(({ path }) => /\.(avhdx?|vhd)$/i.test(path)) ||
      record.files.filter(({ path }) => /\.vmcx$/i.test(path)).length !== 1
    )
      return undefined;
    const diskPath = join(record.root, file.path);
    const { path: _, sha256, ...expected } = file;
    const seal = canonical([record.proof, configPath, diskPath, expected]);
    const cached = this.checkoutSystems.get(record.proof.name);
    if (cached?.seal === seal) return cached.observation;
    const observation = (async () => {
      try {
        const observed = hyperVVhdxLayerSchema.parse(
          await discover({ configPath, diskPath }),
        );
        const actual = await fileIdentity(diskPath, true);
        // Attaching read-only parents can update ctime without changing bytes.
        actual.ctimeNs = expected.ctimeNs;
        if (
          win32.normalize(observed.path).toLowerCase() !==
            win32.normalize(diskPath).toLowerCase() ||
          observed.digest !== `sha256:${sha256}` ||
          canonical(actual) !== canonical(expected)
        )
          return undefined;
        return observed;
      } catch {
        return undefined;
      }
    })();
    const entry = { seal, observation };
    this.checkoutSystems.set(record.proof.name, entry);
    const observed = await observation;
    if (!observed && this.checkoutSystems.get(record.proof.name) === entry)
      this.checkoutSystems.delete(record.proof.name);
    return observed;
  }
}
