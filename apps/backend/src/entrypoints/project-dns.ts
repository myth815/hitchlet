import { createSocket } from "node:dgram";

// The project provider answers known names first. This terminal, non-recursive
// upstream must never send a miss to a site or public resolver.
export function answerProjectMiss(query: Buffer, domain: string) {
  if (
    query.length < 17 ||
    query.length > 4096 ||
    (query.readUInt16BE(2) & 0xfa40) !== 0 ||
    query.readUInt16BE(4) !== 1 ||
    query.readUInt32BE(6) !== 0
  )
    return;
  const labels: string[] = [];
  let offset = 12;
  while (true) {
    const size = query[offset++];
    // The first question has no preceding name to compress against.
    if (size === undefined || size > 63 || offset + size > 267) return;
    if (size === 0) break;
    if (offset + size > query.length) return;
    labels.push(query.toString("latin1", offset, offset + size).toLowerCase());
    offset += size;
  }
  if (offset + 4 > query.length || query.readUInt16BE(offset + 2) !== 1) return;
  const suffix = domain.split(".");
  const start = labels.length - suffix.length;
  const scoped =
    start >= 0 &&
    suffix.every((label, index) => labels[start + index] === label);
  // No negative cache TTL. A just-published alias must work immediately.
  // Echo only the transaction and question, never EDNS options or arbitrary tails.
  const response = Buffer.from(query.subarray(0, offset + 4));
  const code = scoped ? (start === 0 ? 0x8400 : 0x8403) : 0x8005;
  response.writeUInt16BE(code | (query.readUInt16BE(2) & 0x0100), 2);
  response.writeUInt16BE(0, 10);
  return response;
}

/** One dedicated directory suffix, with no ticket, controller or gateway credentials. */
export function projectDnsSocket(domain: string) {
  const socket = createSocket("udp4");
  socket.on("message", (packet, remote) => {
    const reply = answerProjectMiss(packet, domain);
    if (reply && remote.port)
      socket.send(reply, remote.port, remote.address, () => {});
  });
  return socket;
}
