/**
 * Encodes the existing two-column ordering for a read page.
 * @param createdAt - Creation time of the last row.
 * @param id - Stable identifier of the last row.
 * @returns The cursor used to resume after that row.
 */
export function cursorEncode(createdAt: number, id: string): string {
  return Buffer.from(JSON.stringify({ createdAt, id })).toString("base64url");
}

/**
 * Decodes a cursor for the original creation time and identifier ordering.
 * @param value - Cursor supplied by the caller.
 * @returns The resume position or null for an absent or invalid cursor.
 */
export function cursorDecode(
  value: string | undefined,
): { createdAt: number; id: string } | null {
  if (!value) return null;
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    );
    if (typeof decoded !== "object" || decoded === null) return null;
    const r = decoded as Record<string, unknown>;
    return Number.isSafeInteger(r.createdAt) && typeof r.id === "string"
      ? { createdAt: r.createdAt as number, id: r.id }
      : null;
  } catch {
    return null;
  }
}
