import { z } from "zod";

/** The server explicitly refused to create anything. Transport failures remain uncertain. */
export class NetBirdRefusal extends Error {
  constructor(readonly status: number) {
    super("netbird_api_" + status);
  }
}

export type Method = "GET" | "POST" | "DELETE" | "PUT";
export type Body = Record<string, unknown>;
export const identifier = z.string().regex(/^[a-zA-Z0-9_-]+$/u);
const resource = z.object({ id: identifier }).passthrough();
export type Row = z.output<typeof resource>;
export const ids = (value: unknown) =>
  z
    .array(z.union([identifier, resource]))
    .parse(value)
    .map((v) => (typeof v === "string" ? v : v.id));
export const fail = (reason: string): never => {
  throw new Error("netbird_endpoint_" + reason);
};

export type Call = (
  method: Method,
  path: string,
  body?: Body,
) => Promise<unknown>;

/** Both resource families must use exact provider identities and read back deletions. */
export abstract class NetBirdObjects {
  protected constructor(protected readonly call: Call) {}
  protected async list(path: string) {
    return z.array(resource).parse(await this.call("GET", path));
  }
  protected async find(path: string, name: string, id?: string) {
    return this.findIn(await this.list(path), name, id);
  }
  protected findIn(items: Row[], name: string, id?: string) {
    const rows = items.filter((r) => r.name === name || r.id === id);
    if (
      rows.length > 1 ||
      rows.some((r) => r.name !== name || (id !== undefined && r.id !== id))
    )
      fail("identity_changed");
    return rows[0];
  }
  protected async remove(path: string, row: Row) {
    try {
      await this.call("DELETE", path + "/" + row.id);
    } catch {
      if ((await this.list(path)).some((r) => r.id === row.id))
        fail("delete_unknown");
    }
    if ((await this.list(path)).some((r) => r.id === row.id))
      fail("delete_unconfirmed");
  }
}
