import type { RemoteEndpoint } from "@hitchlet/lease-remote";

/** Format an SSH or desktop endpoint, including brackets around IPv6 hosts. */
export function address({ host, port }: RemoteEndpoint): string {
  return (host.includes(":") ? "[" + host + "]" : host) + ":" + port;
}
