// IronRDP's RDCleanPath v1 wraps X.224 negotiation and the TLS peer chain in DER.
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { connect as secure, type DetailedPeerCertificate } from "node:tls";
import type { WebSocket } from "ws";
import { bytes } from "./network.js";

const version = Buffer.of(0x0d, 0x3e);

function invalid(): never {
  throw new Error("Invalid RDP negotiation");
}

function read(input: Buffer, tag: number): [Buffer, Buffer] {
  if (input.length < 2 || input[0] !== tag) invalid();
  let end = 2;
  let length = input[1]!;
  if (length >= 128) {
    const count = length & 127;
    if (count < 1 || count > 3 || input.length < end + count || !input[end])
      invalid();
    length = input.readUIntBE(end, count);
    end += count;
    if (length < 128) invalid();
  }
  if (end + length > input.length) invalid();
  return [input.subarray(end, end + length), input.subarray(end + length)];
}

function only(input: Buffer, tag: number): Buffer {
  const [value, rest] = read(input, tag);
  if (rest.length) invalid();
  return value;
}

function tlv(tag: number, contents: Buffer): Buffer {
  const length = contents.length;
  const header =
    length < 128
      ? Buffer.of(tag, length)
      : length < 256
        ? Buffer.of(tag, 0x81, length)
        : length < 65536
          ? Buffer.of(tag, 0x82, length >> 8, length & 255)
          : Buffer.of(
              tag,
              0x83,
              length >> 16,
              (length >> 8) & 255,
              length & 255,
            );
  return Buffer.concat([header, contents]);
}
const field = (index: number, tag: number, contents: Buffer) =>
  tlv(0xa0 + index, tlv(tag, contents));

export function readRdpRequest(
  packet: Buffer,
  endpoint: string,
  session: string,
): Buffer {
  if (packet.length > 8192) invalid();
  const [v, afterVersion] = read(only(packet, 0x30), 0xa0);
  const [dest, afterDest] = read(afterVersion, 0xa2);
  const [auth, afterAuth] = read(afterDest, 0xa3);
  if (
    !only(v, 0x02).equals(version) ||
    only(dest, 0x0c).toString() !== endpoint ||
    only(auth, 0x0c).toString() !== session
  )
    invalid();
  const x224 = only(only(afterAuth, 0xa6), 0x04);
  if (
    x224.length < 11 ||
    x224[0] !== 3 ||
    x224[1] !== 0 ||
    x224.readUInt16BE(2) !== x224.length ||
    x224[4] !== x224.length - 5 ||
    x224[5] !== 0xe0
  )
    invalid();
  return x224;
}

function exact(
  socket: Duplex,
  length: number,
  signal: AbortSignal,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off("readable", check);
      socket.off("close", fail);
      socket.off("end", fail);
      socket.off("error", fail);
      signal.removeEventListener("abort", fail);
    };
    const fail = () => {
      cleanup();
      reject(new Error("RDP upstream closed"));
    };
    const check = () => {
      const data: Buffer | null = socket.read(length);
      if (data !== null) {
        cleanup();
        if (data.length === length) resolve(data);
        else reject(new Error("Truncated RDP upstream frame"));
      }
    };
    socket.on("readable", check);
    socket.on("close", fail);
    socket.on("end", fail);
    socket.on("error", fail);
    signal.addEventListener("abort", fail, { once: true });
    if (signal.aborted || socket.destroyed || socket.readableEnded) fail();
    else check();
  });
}

export async function negotiateRdp(
  ws: WebSocket,
  destination: string,
  session: string,
  signal: AbortSignal,
  dial: (signal: AbortSignal) => Promise<Duplex>,
) {
  const [data, binary] = await once(ws, "message", { signal });
  if (!binary) invalid();
  const request = readRdpRequest(bytes(data), destination, session);
  const socket = await dial(signal);
  try {
    socket.write(request);
    const header = await exact(socket, 4, signal);
    const length = header.readUInt16BE(2);
    if (header[0] !== 3 || header[1] !== 0 || length !== 19) invalid();
    const body = await exact(socket, length - 4, signal);
    if (
      body[0] !== length - 5 ||
      body[1] !== 0xd0 ||
      body[7] !== 2 ||
      body.readUInt16LE(9) !== 8 ||
      ![1, 2, 8].includes(body.readUInt32LE(11))
    )
      invalid();
    // RDP deployments commonly use a self-signed peer certificate. IronRDP receives
    // that exact peer chain for its protocol handshake and CredSSP channel binding.
    const tls = secure({ socket, rejectUnauthorized: false });
    tls.on("error", () => {});
    try {
      await once(tls, "secureConnect", { signal });
      const chain: Buffer[] = [];
      const seen = new Set<string>();
      let certificate: DetailedPeerCertificate | undefined =
        tls.getPeerCertificate(true);
      while (certificate?.raw && !seen.has(certificate.fingerprint256)) {
        seen.add(certificate.fingerprint256);
        chain.push(tlv(0x04, certificate.raw));
        certificate = certificate.issuerCertificate;
      }
      if (!chain.length) invalid();
      ws.send(
        tlv(
          0x30,
          Buffer.concat([
            field(0, 0x02, version),
            field(6, 0x04, Buffer.concat([header, body])),
            field(7, 0x30, Buffer.concat(chain)),
            field(9, 0x0c, Buffer.from(destination)),
          ]),
        ),
        { binary: true },
      );
      return tls;
    } catch (error) {
      tls.destroy();
      throw error;
    }
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
