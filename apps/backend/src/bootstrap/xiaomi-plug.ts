import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { createSocket } from "node:dgram";
import { z } from "zod";
import { PlugMismatch, type PlugPort } from "@hitchlet/inventory";
import { ApplicationError } from "@hitchlet/contracts/application-errors";

// The MIoT property layout belongs to the exact model that reported its identity.
type Property = readonly [service: number, property: number];
type XiaomiModel = { power: Property; watts?: Property };
const models = new Map<string, XiaomiModel>([
  ["cuco.plug.v3", { power: [2, 1], watts: [11, 2] }],
]);

export const xiaomiModels = [...models.keys()];

export function validateXiaomiPlug(deviceId: string, token?: string) {
  if (
    !/^[1-9]\d{0,9}$/.test(deviceId) ||
    Number(deviceId) > 0xffffffff ||
    (token !== undefined && !/^[a-fA-F0-9]{32}$/.test(token))
  )
    throw new ApplicationError("invalid_request");
}

export async function datagram(host: string, packet: Buffer): Promise<Buffer> {
  const socket = createSocket("udp4");
  const timeout = setTimeout(() => socket.close(), 2500);
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Plug unresponsive")));
      socket.once("message", resolve);
      socket.connect(54321, host, () =>
        socket.send(packet, (err) => {
          if (err) reject(err);
        }),
      );
    });
  } finally {
    clearTimeout(timeout);
    try {
      socket.close();
    } catch {
      /* timed out */
    }
  }
}

function md5(...buffers: Buffer[]) {
  const hash = createHash("md5");
  for (const buffer of buffers) hash.update(buffer);
  return hash.digest();
}
const responseSchema = z.object({
  id: z.number().int(),
  result: z.array(
    z.object({
      did: z.string(),
      siid: z.number(),
      piid: z.number(),
      code: z.number(),
      value: z.union([z.boolean(), z.number()]).optional(),
    }),
  ),
});

// Local miIO transport. Never repeat a write on a lost response. The caller owns readback.
export class XiaomiPlug implements PlugPort {
  private power?: Property;
  watts?: () => Promise<number>;
  constructor(
    private readonly target: { deviceId: string; address: string },
    private readonly token: Buffer,
    private readonly exchange = datagram,
  ) {}
  private async rpc(method: string, params: unknown[]) {
    const target = this.target;
    const hello = Buffer.alloc(32, 255);
    hello.writeUInt32BE(0x21310020);
    const discovery = await this.exchange(target.address, hello);
    const did = target.deviceId;
    if (
      discovery.length !== 32 ||
      discovery.readUInt32BE() !== 0x21310020 ||
      String(discovery.readUInt32BE(8)) !== did
    )
      throw new PlugMismatch();
    const key = md5(this.token),
      iv = md5(key, this.token);
    const id = randomInt(1, 0x7fffffff);
    const clear = JSON.stringify({
      id,
      method,
      params,
    });
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const body = Buffer.concat([cipher.update(clear), cipher.final()]);
    const header = Buffer.from(discovery.subarray(0, 16));
    header.writeUInt16BE(32 + body.length, 2);
    header.writeUInt32BE(0, 4);
    const raw = await this.exchange(
      target.address,
      Buffer.concat([header, md5(header, this.token, body), body]),
    );
    if (
      raw.length <= 32 ||
      raw.readUInt16BE() !== 0x2131 ||
      raw.readUInt16BE(2) !== raw.length ||
      String(raw.readUInt32BE(8)) !== did ||
      !timingSafeEqual(
        raw.subarray(16, 32),
        md5(raw.subarray(0, 16), this.token, raw.subarray(32)),
      )
    )
      throw new Error("Invalid plug response");
    const decipher = createDecipheriv("aes-128-cbc", key, iv);
    const reply = z.object({ id: z.number(), result: z.unknown() }).parse(
      JSON.parse(
        Buffer.concat([decipher.update(raw.subarray(32)), decipher.final()])
          .toString()
          .replace(/\0+$/, ""),
      ),
    );
    if (reply.id !== id) throw new Error("Plug reply id mismatch");
    return reply;
  }
  async identify() {
    delete this.power;
    delete this.watts;
    const reply = await this.rpc("miIO.info", []);
    const info = z
      .object({ model: z.string(), mac: z.string().optional() })
      .parse(reply.result);
    const spec = models.get(info.model);
    if (!spec) throw new PlugMismatch();
    this.power = spec.power;
    const meter = spec.watts;
    if (meter)
      this.watts = async () =>
        z
          .number()
          .nonnegative()
          .parse(await this.property(...meter));
    return { model: info.model, fingerprint: info.mac?.toLowerCase() ?? null };
  }
  private async property(siid: number, piid: number, value?: boolean) {
    const did = this.target.deviceId;
    const reply = responseSchema.parse(
      await this.rpc(
        value === undefined ? "get_properties" : "set_properties",
        [{ did, siid, piid, value }],
      ),
    );
    const item = reply.result[0];
    if (
      !item ||
      item.code !== 0 ||
      item.did !== did ||
      item.siid !== siid ||
      item.piid !== piid
    )
      throw new Error("Plug property unavailable");
    return item.value;
  }
  async set(on: boolean) {
    if (!this.power) throw new PlugMismatch();
    await this.property(...this.power, on);
  }
  async state() {
    if (!this.power) throw new PlugMismatch();
    return z.boolean().parse(await this.property(...this.power));
  }
}
