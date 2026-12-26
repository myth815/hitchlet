import { statfs } from "node:fs/promises";

/** Project the backing filesystem's real available space without a configured quota. */
export async function requireEngineStorageCapacity(
  root: string,
  requiredMiB: number,
): Promise<void> {
  const disk = await statfs(root);
  if (requiredMiB > Math.floor((disk.bavail * disk.bsize) / 1048576))
    throw new Error("engine_storage_capacity_unavailable");
}
