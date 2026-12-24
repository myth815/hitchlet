import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  XiaomiPlug,
  validateXiaomiPlug,
} from "../src/bootstrap/xiaomi-plug.js";
const device = {
  model: "cuco.plug.v3" as const,
  address: "192.0.2.3",
  deviceId: "9136",
};
const token = Buffer.from("0123456789abcdef");
const digest = (...items: Buffer[]) =>
  createHash("md5").update(Buffer.concat(items)).digest();
const key = digest(token),
  iv = digest(key, token);
it("verifies the miIO identity, message checksum, reply ID and MIoT switch and watt properties", async () => {
  let on = true,
    writes = 0,
    error = "";
  const plug = new XiaomiPlug(device, token, async (host, request) => {
    expect(host).toBe(device.address);
    const header = Buffer.alloc(32);
    header.writeUInt32BE(0x21310020);
    header.writeUInt32BE(error === "device" ? 1 : 9136, 8);
    header.writeUInt32BE(12345, 12);
    if (request.length === 32) {
      expect(request.toString("hex")).toBe("21310020" + "ff".repeat(28));
      return header;
    }
    expect(request.readUInt32BE(12)).toBe(12345);
    expect(request.subarray(16, 32)).toEqual(
      digest(request.subarray(0, 16), token, request.subarray(32)),
    );
    const cipher = createDecipheriv("aes-128-cbc", key, iv);
    const {
      method,
      id,
      params: [p],
    } = JSON.parse(
      Buffer.concat([
        cipher.update(request.subarray(32)),
        cipher.final(),
      ]).toString(),
    );
    if (method === "miIO.info") {
      const encoder = createCipheriv("aes-128-cbc", key, iv);
      const data = Buffer.concat([
        encoder.update(
          JSON.stringify({
            id,
            result: {
              model: error === "model" ? "unknown.model" : device.model,
            },
          }),
        ),
        encoder.final(),
      ]);
      header.writeUInt16BE(32 + data.length, 2);
      digest(header.subarray(0, 16), token, data).copy(header, 16);
      return Buffer.concat([header, data]);
    }
    expect(p.did).toBe(device.deviceId);
    expect([
      [2, 1],
      [11, 2],
    ]).toContainEqual([p.siid, p.piid]);
    if (method === "set_properties") {
      ++writes;
      on = p.value;
      expect(p.siid).toBe(2);
    } else expect(method).toBe("get_properties");
    const encoder = createCipheriv("aes-128-cbc", key, iv);
    const result = { ...p, code: 0, value: p.siid === 2 ? on : 72.5 };
    const data = Buffer.concat([
      encoder.update(
        JSON.stringify({ id: error === "id" ? id + 1 : id, result: [result] }),
      ),
      encoder.final(),
    ]);
    header.writeUInt16BE(32 + data.length, 2);
    if (error !== "signature")
      digest(header.subarray(0, 16), token, data).copy(header, 16);
    return Buffer.concat([header, data]);
  });
  await expect(plug.identify()).resolves.toEqual({
    model: device.model,
    fingerprint: null,
  });
  expect(await plug.state()).toBe(true);
  await plug.set(false);
  expect(await plug.state()).toBe(false);
  await plug.set(true);
  expect(await plug.watts!()).toBe(72.5);
  for (error of ["device", "signature", "id"])
    await expect(plug.state()).rejects.toThrow();
  error = "model";
  await expect(plug.identify()).rejects.toThrow();
  await expect(plug.set(false)).rejects.toThrow();
  expect(writes).toBe(2);
});

it("merges matching replies from multiple interfaces without treating an anonymous frame as a plug", async () => {
  const { mergeDiscovery } = await import("../src/bootstrap/miio-network.js");
  const packet = Buffer.alloc(32);
  packet.writeUInt32BE(0x21310020);
  const address = device.address;
  const anonymous = Buffer.from(packet);
  packet.writeUInt32BE(9136, 8);
  expect(
    mergeDiscovery([
      {
        name: "direct",
        answers: [
          { address, packet },
          { address, packet: anonymous },
        ],
      },
      { name: "relay", answers: [{ address, packet }] },
    ]),
  ).toEqual({
    paths: 2,
    candidates: [{ address, deviceId: "9136", sources: ["direct", "relay"] }],
  });
});

it("keeps Xiaomi-specific DID and LAN token constraints in its adapter", () => {
  expect(() => validateXiaomiPlug("another-id")).toThrow();
  expect(() => validateXiaomiPlug("4294967296")).toThrow();
  expect(() => validateXiaomiPlug("12345", "not-hex")).toThrow();
  expect(() => validateXiaomiPlug("12345", "a".repeat(32))).not.toThrow();
});
