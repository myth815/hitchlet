import { randomUUID } from "node:crypto";

export class EndpointApi {
  rows: Record<string, Record<string, unknown>[]> = {
    groups: [{ id: "all", name: "All", peers_count: 0, resources_count: 0 }],
    peers: [],
    policies: [],
    "setup-keys": [],
    routes: [],
    "dns/nameservers": [],
    "dns/zones": [],
    records: [],
  };
  posts: string[] = [];
  lose = new Set<string>();
  reject?: { kind: string; status: number };
  offline = false;
  beforeReply?: (kind: string) => Promise<void>;
  fetch: typeof fetch = async (url, input) => {
    const [, , root, child, zone, record, recordId] = new URL(
      String(url),
    ).pathname.split("/");
    const [kind, id] =
      root === "dns" && child === "nameservers"
        ? ["dns/nameservers", zone]
        : root === "dns"
          ? record
            ? ["records", recordId]
            : ["dns/zones", zone]
          : [root, child];
    if (this.offline) throw new Error("offline");
    const items = this.rows[kind!]!;
    if (input?.method === "PUT" && kind === "groups") {
      const current = items.find((g) => g.id === id)!;
      const body = JSON.parse(String(input.body));
      Object.assign(current, body, { peers_count: body.peers.length });
      if (this.lose.delete("put:groups")) throw Error("lost");
      return Response.json(current);
    }
    if (input?.method === "POST") {
      const data = { ...JSON.parse(String(input.body)), id: randomUUID() };
      this.posts.push(kind!);
      if (this.reject?.kind === kind && this.reject)
        return new Response(null, { status: this.reject.status });
      if (kind === "groups")
        Object.assign(data, { peers_count: 0, resources_count: 0 });
      if (kind === "setup-keys")
        Object.assign(data, { used_times: 0, revoked: false });
      items.push(data);
      await this.beforeReply?.(kind!);
      if (this.lose.delete(kind!)) throw new Error("lost");
      return Response.json({
        ...data,
        ...(kind === "setup-keys" ? { key: "ephemeral-only" } : {}),
      });
    }
    if (input?.method === "DELETE") {
      this.rows[kind!] = items.filter((r) => r.id !== id);
      if (this.lose.delete("delete:" + kind)) throw new Error("lost");
      return new Response(null, { status: 204 });
    }
    return Response.json(items);
  };
}
