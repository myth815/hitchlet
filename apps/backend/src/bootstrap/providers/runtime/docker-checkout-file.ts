import { posix } from "node:path";
import type { DockerEngineTransport } from "@hitchlet/provider-docker";
import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import {
  archiveName,
  CheckoutTarReader,
  type CheckoutTarEntry,
} from "./checkout-content-tar.js";

const modeDirectory = 0x80000000;
const modeType = 0x8f280000; // Go FileMode.ModeType; excludes permissions/flags.
const missing = () => new CheckoutStorageError("not_found");
const changed = () =>
  new CheckoutStorageError(
    "storage_unavailable",
    "checkout_exact_file_receipt_changed",
  );

type Stat = { name: string; size: number; mode: number; linkTarget: string };
function parseStat(response: Response): Stat {
  try {
    const raw = response.headers.get("x-docker-container-path-stat");
    if (!raw || raw.length > 32768) throw Error();
    const v = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    if (
      typeof v.name !== "string" ||
      !Number.isSafeInteger(v.size) ||
      v.size < 0 ||
      !Number.isInteger(v.mode) ||
      v.mode < 0 ||
      v.mode > 0xffffffff ||
      typeof v.linkTarget !== "string"
    )
      throw Error();
    return v;
  } catch {
    throw changed();
  }
}

/** Docker's existing stopped immutable helper exposes point stat and exact archive.
 * Validate every ancestor without following a consumer link, then transfer only
 * the selected regular file. This is not native byte seek or directory listing.
 */
export async function openDockerExactContentFile(
  transport: DockerEngineTransport,
  helper: string,
  prefix: "" | "/workspace",
  logicalPath: string,
  signal: AbortSignal,
): Promise<AsyncGenerator<CheckoutTarEntry>> {
  if (!logicalPath || archiveName(logicalPath) !== logicalPath) throw missing();
  const parts = logicalPath.split("/");
  if (
    !prefix &&
    (["proc", "sys", "dev"].includes(parts[0]!) ||
      [".dockerenv", "etc/hosts", "etc/hostname", "etc/resolv.conf"].includes(
        logicalPath,
      ))
  )
    throw new CheckoutStorageError(
      "storage_content_unsupported",
      "checkout_runtime_generated_path_unsupported",
    );
  const base = "containers/" + helper + "/archive?path=";
  const endpoint = (path: string) => base + encodeURIComponent(path);
  let path: string = prefix;
  let stat: Stat | undefined;
  for (const [index, part] of parts.entries()) {
    path += "/" + part;
    const response = await transport.send({
      method: "HEAD",
      path: endpoint(path),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    try {
      if (response.status === 404) throw missing();
      if (!response.ok) throw changed();
      const checked = parseStat(response);
      const expected = index === parts.length - 1 ? 0 : modeDirectory;
      if (
        checked.name !== part ||
        checked.linkTarget ||
        (checked.mode & modeType) >>> 0 !== expected
      )
        throw missing();
      stat = checked;
    } finally {
      await response.body?.cancel();
    }
  }
  const response = await transport.send({
    method: "GET",
    path: endpoint(path),
    signal,
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 404) throw missing();
    throw changed();
  }
  try {
    const actual = parseStat(response);
    if (
      !stat ||
      actual.name !== stat.name ||
      actual.size !== stat.size ||
      actual.mode !== stat.mode ||
      actual.linkTarget !== stat.linkTarget
    )
      throw changed();
  } catch (error) {
    await response.body.cancel();
    throw error;
  }
  const reader = new CheckoutTarReader(response.body).entries();
  return (async function* () {
    try {
      const first = await reader.next();
      if (
        first.done ||
        first.value.name !== posix.basename(logicalPath) ||
        first.value.size !== stat!.size ||
        (first.value.type !== "0" && first.value.type !== "7")
      )
        throw changed();
      yield { ...first.value, name: logicalPath };
    } finally {
      await reader.return(undefined);
    }
  })();
}
