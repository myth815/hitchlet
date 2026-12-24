import { createCipheriv } from "node:crypto";
import { connect } from "node:net";

/** Verifies the leased endpoint actually accepts its allocation password. */
export async function probeVnc(
  host: string,
  port: number,
  password: string,
  timeoutMs = 6_000,
): Promise<void> {
  if (!/^[A-Za-z0-9_-]{8}$/.test(password))
    throw new Error("Invalid allocation VNC password");
  const socket = connect({
    host,
    port,
    signal: AbortSignal.timeout(timeoutMs),
  });
  socket.setTimeout(timeoutMs, () =>
    socket.destroy(new Error("VNC readiness timed out")),
  );
  const chunks = socket.iterator({ destroyOnReturn: false });
  let buffer = Buffer.alloc(0);
  async function read(bytes: number): Promise<Buffer> {
    while (buffer.length < bytes) {
      const result = await chunks.next();
      if (result.done)
        throw new Error("VNC readiness closed before authentication");
      buffer = Buffer.concat([buffer, Buffer.from(result.value)]);
      if (buffer.length > 8192)
        throw new Error("Invalid RFB readiness message");
    }
    const head = buffer.subarray(0, bytes);
    buffer = buffer.subarray(bytes);
    return head;
  }
  try {
    const version = (await read(12)).toString("ascii");
    if (version !== "RFB 003.008\n" && version !== "RFB 003.007\n")
      throw new Error("Unexpected RFB server version");
    socket.write(version);
    const number = (await read(1))[0];
    if (number !== 1 || (await read(1))[0] !== 2)
      throw new Error("VNC endpoint must require password authentication");
    socket.write(Buffer.of(2));
    const challenge = await read(16);
    // RFB bit-reverses the eight password bytes and uses legacy DES. Repeated
    // keys in the supported 3DES primitive produce the protocol's same DES.
    const key = Buffer.from(password, "ascii").map((byte) => {
      let result = 0;
      for (let i = 0; i < 8; i++) result |= ((byte >> i) & 1) << (7 - i);
      return result;
    });
    const cipher = createCipheriv(
      "des-ede3",
      Buffer.concat([key, key, key]),
      null,
    );
    cipher.setAutoPadding(false);
    socket.write(Buffer.concat([cipher.update(challenge), cipher.final()]));
    if ((await read(4)).readUInt32BE() !== 0)
      throw new Error("VNC rejected the allocated password");
  } finally {
    socket.destroy();
    await chunks.return?.();
  }
}
