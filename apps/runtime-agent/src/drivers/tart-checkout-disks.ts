import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import {
  tartAllocationIdentitySchema,
  tartBlankWorkspaceBytesSchema,
} from "@hitchlet/contracts/internal";
import { hash } from "../canonical.js";
import { assertCommandActive, currentCommandSignal } from "../command-exec.js";
import { cloneTartFile } from "./tart-project-disk.js";

export const tartSystemFiles = [
  "config.json",
  "disk.img",
  "nvram.bin",
] as const;
export const tartStateFile = "state.vzvmsave";

const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const slotIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const volumeIdSchema = z.uuid().transform((value) => value.toLowerCase());
const imageSchema = z.strictObject({
  path: z.string().refine(isAbsolute),
  digest: digestSchema,
  bytes: z.number().int().positive().safe(),
});
const systemSchema = z.strictObject({
  "config.json": imageSchema,
  "disk.img": imageSchema,
  "nvram.bin": imageSchema,
});
const workspaceSchema = z.strictObject({
  slotId: slotIdSchema,
  volumeId: volumeIdSchema,
  image: imageSchema,
});
const blankWorkspaceSchema = z.strictObject({
  slotId: slotIdSchema,
  blankBytes: tartBlankWorkspaceBytesSchema,
});
const workspacesSchema = z
  .array(z.union([workspaceSchema, blankWorkspaceSchema]))
  .refine(
    distinctWorkspaces,
    "Tart Workspace slots and volume identities must be unique",
  );

// Runtime-local physical inputs. Storage owns the version, checkout and retention IDs.
export const tartCheckoutDisksSchema = z.strictObject({
  system: systemSchema.optional(),
  workspaces: workspacesSchema,
  execution: z
    .strictObject({
      mode: z.enum(["off", "prefer", "require"]),
      capturedBy: tartAllocationIdentitySchema.optional(),
    })
    .optional(),
});
export const tartCaptureSelectionSchema = z
  .strictObject({
    system: z.boolean(),
    workspaceSlotIds: z.array(slotIdSchema),
    retainExecution: z.boolean(),
  })
  .refine(
    ({ system, workspaceSlotIds, retainExecution }) =>
      (system || workspaceSlotIds.length > 0) &&
      (!retainExecution || system) &&
      new Set(workspaceSlotIds).size === workspaceSlotIds.length,
    "Tart capture requires a unique nonempty selection and a system for execution",
  );

const retainedDisksSchema = z.strictObject({
  stopPointId: z.uuid(),
  system: systemSchema.optional(),
  workspaces: z.array(workspaceSchema).refine(distinctWorkspaces),
  state: imageSchema.optional(),
});
const diskReceiptSchema = z.strictObject({
  binding: digestSchema,
  disks: retainedDisksSchema,
});
const layerSchema = z.strictObject({
  slotId: slotIdSchema,
  device: z.string(),
  inode: z.string(),
  bytes: z.number().int().positive().safe(),
  blankToken: z.uuid().optional(),
});
const layerReceiptSchema = z.strictObject({
  binding: digestSchema,
  layers: z.array(layerSchema),
});

type Image = z.infer<typeof imageSchema>;
type System = z.infer<typeof systemSchema>;
type Workspace =
  | z.infer<typeof workspaceSchema>
  | z.infer<typeof blankWorkspaceSchema>;
export type TartCheckoutDisks = z.infer<typeof tartCheckoutDisksSchema>;
export type TartCaptureSelection = z.infer<typeof tartCaptureSelectionSchema>;
export type TartRetainedDisks = z.infer<typeof retainedDisksSchema>;
type WorkspaceLayer = Readonly<{
  slotId: string;
  path: string;
}>;
export type TartMountedWorkspaceLayer = WorkspaceLayer &
  Readonly<{ volumeId: string }>;
export type TartWorkspaceLayer =
  | TartMountedWorkspaceLayer
  | (WorkspaceLayer &
      Readonly<{ blank: Readonly<{ token: string; bytes: number }> }>);

function distinctWorkspaces(workspaces: readonly Workspace[]): boolean {
  const volumes = workspaces.flatMap((slot) =>
    "volumeId" in slot ? [slot.volumeId] : [],
  );
  return (
    new Set(volumes).size === volumes.length &&
    new Set(workspaces.map(({ slotId }) => slotId.toLowerCase())).size ===
      workspaces.length
  );
}

const receiptFile = "receipt.json";

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const entry = await lstat(path);
  if (
    !entry.isDirectory() ||
    entry.uid !== process.getuid?.() ||
    (entry.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  )
    throw new Error("tart_checkout_directory_not_private");
}

async function imageInfo(path: string, sealed: boolean) {
  const entry = await lstat(path, { bigint: true });
  if (
    !entry.isFile() ||
    entry.nlink !== 1n ||
    entry.uid !== BigInt(process.getuid?.() ?? -1) ||
    (sealed ? (entry.mode & 0o222n) !== 0n : (entry.mode & 0o022n) !== 0n) ||
    entry.size <= 0n ||
    entry.size > BigInt(Number.MAX_SAFE_INTEGER) ||
    (await realpath(path)) !== path
  )
    throw new Error("tart_checkout_image_unsafe");
  return entry;
}

function fingerprint(info: Awaited<ReturnType<typeof imageInfo>>): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return (
    suffix !== "" &&
    suffix !== ".." &&
    !suffix.startsWith(".." + sep) &&
    !isAbsolute(suffix)
  );
}

function workspaceImage(root: string, slotId: string): string {
  return join(root, "workspace-" + slotId + ".img");
}

async function createBlankWorkspace(
  path: string,
  bytes: number,
  token: string,
): Promise<void> {
  assertCommandActive();
  const disk = await open(path, "wx", 0o600);
  try {
    await disk.truncate(bytes);
    const marker = Buffer.alloc(4096);
    marker.write("HITCHLET-BLANK-WORKSPACE\n" + token + "\n", "utf8");
    await disk.writeFile(marker);
    await disk.sync();
  } finally {
    await disk.close();
  }
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** APFS materialization for closed, standalone raw images. No OCI or stacked disk is resolved here. */
export class TartCheckoutFiles {
  readonly #verified = new Map<string, { stamp: string; digest: string }>();

  constructor(
    private readonly clone: (
      source: string,
      target: string,
    ) => Promise<void> = cloneTartFile,
  ) {}

  async verify(image: Image, roots: readonly string[]): Promise<void> {
    if (!roots.some((root) => within(root, image.path)))
      throw new Error("tart_checkout_parent_outside_managed_storage");
    const actual = await this.prove(image.path);
    if (actual.digest !== image.digest || actual.bytes !== image.bytes)
      throw new Error("tart_checkout_parent_digest_mismatch");
  }

  async materializeSystem(
    target: string,
    stagingRoot: string,
    system: System,
    roots: readonly string[],
    state?: Image,
  ): Promise<void> {
    const files: ReadonlyArray<readonly [string, Image]> = [
      ...tartSystemFiles.map((name) => [name, system[name]] as const),
      ...(state ? [[tartStateFile, state] as const] : []),
    ];
    await Promise.all(files.map(([, image]) => this.verify(image, roots)));
    await this.publish(stagingRoot, target, async (staging) => {
      for (const [name, image] of files)
        await this.cloneWritable(image, join(staging, name), roots);
    });
  }

  async materializeWorkspaces(
    directory: string,
    workspaces: readonly Workspace[],
    roots: readonly string[],
    create = true,
  ): Promise<readonly TartWorkspaceLayer[]> {
    if (workspaces.length === 0) return [];
    const ordered = [...workspaces].sort((a, b) =>
      a.slotId < b.slotId ? -1 : 1,
    );
    const target = join(directory, "hitchlet-workspaces");
    const binding = hash(ordered);
    if (!(await lstat(target).catch(missing))) {
      if (!create) throw new Error("tart_checkout_workspace_layers_missing");
      await Promise.all(
        ordered.flatMap((slot) =>
          "image" in slot ? [this.verify(slot.image, roots)] : [],
        ),
      );
      await this.publish(directory, target, async (staging) => {
        const layers = [];
        for (const slot of ordered) {
          const path = workspaceImage(staging, slot.slotId);
          let blankToken: string | undefined;
          if ("image" in slot)
            await this.cloneWritable(slot.image, path, roots);
          else {
            blankToken = randomUUID();
            await createBlankWorkspace(path, slot.blankBytes, blankToken);
          }
          const info = await imageInfo(path, false);
          layers.push({
            slotId: slot.slotId,
            device: String(info.dev),
            inode: String(info.ino),
            bytes: Number(info.size),
            ...(blankToken && { blankToken }),
          });
        }
        await writeFile(
          join(staging, receiptFile),
          JSON.stringify({ binding, layers }),
          {
            flag: "wx",
            mode: 0o400,
            flush: true,
          },
        );
      });
    }
    await privateDirectory(target);
    const layers = layerReceiptSchema.parse(await this.readReceipt(target));
    if (layers.binding !== binding || layers.layers.length !== ordered.length)
      throw new Error("tart_checkout_workspace_binding_changed");
    return Promise.all(
      ordered.map(async (slot, index) => {
        const { slotId } = slot;
        const path = workspaceImage(target, slotId);
        const receipt = layers.layers[index];
        const info = await imageInfo(path, false);
        if (
          !receipt ||
          receipt.slotId !== slotId ||
          receipt.bytes !== Number(info.size) ||
          receipt.bytes !==
            ("blankBytes" in slot ? slot.blankBytes : slot.image.bytes) ||
          !!receipt.blankToken !== "blankBytes" in slot ||
          receipt.device !== String(info.dev) ||
          receipt.inode !== String(info.ino)
        )
          throw new Error("tart_checkout_workspace_layer_changed");
        if ("volumeId" in slot)
          return { slotId, volumeId: slot.volumeId, path };
        if (!receipt.blankToken)
          throw new Error("tart_checkout_blank_layer_token_missing");
        return {
          slotId,
          blank: { token: receipt.blankToken, bytes: receipt.bytes },
          path,
        };
      }),
    );
  }

  async readCapture(
    target: string,
    binding: string,
    selection: TartCaptureSelection,
    state: boolean,
  ): Promise<TartRetainedDisks | undefined> {
    if (!(await lstat(target).catch(missing))) return undefined;
    await privateDirectory(target);
    const receipt = diskReceiptSchema.parse(await this.readReceipt(target));
    const { disks } = receipt;
    if (
      binding !== receipt.binding ||
      !!disks.system !== selection.system ||
      !!disks.state !== state ||
      hash(disks.workspaces.map(({ slotId }) => slotId).sort()) !==
        hash([...selection.workspaceSlotIds].sort())
    )
      throw new Error("tart_checkout_capture_binding_changed");
    const verify = (image: Image, expected: string) => {
      if (image.path !== expected)
        throw new Error("tart_checkout_capture_path_changed");
      return this.verify(image, [target]);
    };
    if (disks.system) {
      const system = disks.system;
      await Promise.all(
        tartSystemFiles.map((name) => verify(system[name], join(target, name))),
      );
    }
    await Promise.all(
      disks.workspaces.map(({ slotId, image }) =>
        verify(image, workspaceImage(target, slotId)),
      ),
    );
    if (disks.state) await verify(disks.state, join(target, tartStateFile));
    return disks;
  }

  async capture(
    target: string,
    binding: string,
    vmDirectory: string,
    layers: readonly TartMountedWorkspaceLayer[],
    selection: TartCaptureSelection,
    state: boolean,
    verifyWriteStop: () => Promise<void>,
  ): Promise<TartRetainedDisks> {
    if (state !== selection.retainExecution)
      throw new Error("tart_checkout_capture_state_changed");
    const previous = await this.readCapture(target, binding, selection, state);
    if (previous) return previous;
    const selected = layers.filter(({ slotId }) =>
      selection.workspaceSlotIds.includes(slotId),
    );
    if (selected.length !== selection.workspaceSlotIds.length)
      throw new Error("tart_checkout_workspace_selection_changed");

    return this.publish(dirname(target), target, async (staging) => {
      await verifyWriteStop();
      const sources = [
        ...(selection.system
          ? tartSystemFiles.map((name) => join(vmDirectory, name))
          : []),
        ...selected.map(({ path }) => path),
        ...(state ? [join(vmDirectory, tartStateFile)] : []),
      ];
      const initial = new Map(
        await Promise.all(
          sources.map(
            async (source) => [source, await imageInfo(source, false)] as const,
          ),
        ),
      );
      const copy = async (source: string, name: string): Promise<Image> => {
        const before = initial.get(source);
        if (!before) throw new Error("tart_checkout_capture_source_missing");
        const path = join(staging, name);
        await this.clone(source, path);
        const after = await imageInfo(path, false);
        if (
          before.dev !== after.dev ||
          before.ino === after.ino ||
          before.size !== after.size ||
          fingerprint(await imageInfo(source, false)) !== fingerprint(before)
        )
          throw new Error("tart_checkout_capture_source_changed");
        await chmod(path, 0o400);
        await syncPath(path);
        const proof = await this.prove(path);
        const publishedPath = join(target, name);
        const verified = this.#verified.get(path);
        if (verified) {
          this.#verified.delete(path);
          // Renaming the enclosing directory keeps the file inode. A changed
          // stamp on readback still forces a new content verification.
          this.#verified.set(publishedPath, verified);
        }
        return { ...proof, path: publishedPath };
      };
      const system = selection.system
        ? {
            "config.json": await copy(
              join(vmDirectory, "config.json"),
              "config.json",
            ),
            "disk.img": await copy(join(vmDirectory, "disk.img"), "disk.img"),
            "nvram.bin": await copy(
              join(vmDirectory, "nvram.bin"),
              "nvram.bin",
            ),
          }
        : undefined;
      const workspaces = [];
      for (const { slotId, volumeId, path } of selected)
        workspaces.push({
          slotId,
          volumeId,
          image: await copy(path, "workspace-" + slotId + ".img"),
        });
      const disks = {
        stopPointId: randomUUID(),
        ...(system && { system }),
        workspaces,
        ...(state && {
          state: await copy(join(vmDirectory, tartStateFile), tartStateFile),
        }),
      };
      await verifyWriteStop();
      await Promise.all(
        [...initial].map(async ([source, before]) => {
          if (
            fingerprint(await imageInfo(source, false)) !== fingerprint(before)
          )
            throw new Error("tart_checkout_capture_source_changed");
        }),
      );
      await writeFile(
        join(staging, receiptFile),
        JSON.stringify({ binding, disks }),
        {
          flag: "wx",
          mode: 0o400,
          flush: true,
        },
      );
      return disks;
    });
  }

  private async readReceipt(directory: string): Promise<unknown> {
    const path = join(directory, receiptFile);
    if ((await imageInfo(path, true)).size > 1024n * 1024n)
      throw new Error("tart_checkout_receipt_too_large");
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  }

  private async prove(path: string): Promise<Image> {
    assertCommandActive();
    const before = await imageInfo(path, true);
    const stamp = fingerprint(before);
    const cached = this.#verified.get(path);
    if (cached?.stamp === stamp)
      return { path, digest: cached.digest, bytes: Number(before.size) };
    const hash = createHash("sha256");
    const signal = currentCommandSignal();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (fingerprint(await file.stat({ bigint: true })) !== stamp)
        throw new Error("tart_checkout_image_changed_during_read");
      for await (const data of file.createReadStream({
        autoClose: false,
        highWaterMark: 1024 * 1024,
        ...(signal && { signal }),
      }))
        hash.update(data);
    } finally {
      await file.close();
    }
    if (fingerprint(await imageInfo(path, true)) !== stamp)
      throw new Error("tart_checkout_image_changed_during_read");
    const digest = "sha256:" + hash.digest("hex");
    this.#verified.set(path, { stamp, digest });
    return { path, digest, bytes: Number(before.size) };
  }

  private async cloneWritable(
    image: Image,
    target: string,
    roots: readonly string[],
  ) {
    await this.verify(image, roots);
    const source = await imageInfo(image.path, true);
    await this.clone(image.path, target);
    await chmod(target, 0o600);
    const layer = await imageInfo(target, false);
    if (
      source.dev !== layer.dev ||
      source.ino === layer.ino ||
      source.size !== layer.size ||
      fingerprint(await imageInfo(image.path, true)) !== fingerprint(source)
    )
      throw new Error("tart_checkout_parent_changed_during_clone");
    const writable = await open(
      target,
      constants.O_RDWR | constants.O_NOFOLLOW,
    );
    try {
      await writable.sync();
    } finally {
      await writable.close();
    }
    return layer;
  }

  private async publish<T>(
    stagingRoot: string,
    target: string,
    write: (staging: string) => Promise<T>,
  ): Promise<T> {
    await privateDirectory(stagingRoot);
    const staging = await mkdtemp(join(stagingRoot, ".hitchlet-writing-"));
    try {
      const result = await write(staging);
      assertCommandActive();
      await syncPath(staging);
      if (await lstat(target).catch(missing))
        throw new Error("tart_checkout_target_exists");
      await rename(staging, target);
      await syncPath(dirname(target));
      return result;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
