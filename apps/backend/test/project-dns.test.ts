import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { expect, it } from "vitest";
import { directoryConfig } from "../src/bootstrap/network/netbird-directory.js";
import {
  answerProjectMiss,
  projectDnsSocket,
} from "../src/entrypoints/project-dns.js";

const domain = "lab.hitchlet.test";

it("preserves existing directories and requires a dedicated address for the optional responder", () => {
  expect(directoryConfig.parse({ domain })).toEqual({ domain });
  expect(
    directoryConfig.safeParse({
      domain,
      negativeResolver: { ip: "0.0.0.0", port: 5354 },
    }).success,
  ).toBe(false);
});

function question(labels: string[], type = 1) {
  return Buffer.concat([
    Buffer.from("123401000001000000000001", "hex"),
    ...labels.map((s) =>
      Buffer.concat([Buffer.from([s.length]), Buffer.from(s, "latin1")]),
    ),
    Buffer.from([0, 0, type, 0, 1]),
    Buffer.from("00002904d0000000000000", "hex"),
  ]);
}

it("terminates only the delegated suffix and does not carry EDNS data into a reply", () => {
  for (const type of [1, 5, 28, 65]) {
    const q = question(["service", "other", "Lab", "Hitchlet", "test"], type);
    const reply = answerProjectMiss(q, domain)!;
    expect(reply.subarray(0, 12).toString("hex")).toBe(
      "123485030001000000000000",
    );
    expect(reply.subarray(12)).toEqual(q.subarray(12, -11));
    expect(q.readUInt16BE(2)).toBe(256);
  }
  expect(
    answerProjectMiss(question(domain.split(".")), domain)?.readUInt16BE(2),
  ).toBe(0x8500);
  for (const name of [
    ["notlab", "hitchlet", "test"],
    ["host.lab", "hitchlet", "test"],
    ["service", "site", "internal"],
    ["example", "com"],
    ["lab", "hitchlet", "test", "com"],
  ]) {
    expect(answerProjectMiss(question(name), domain)?.readUInt16BE(2)).toBe(
      0x8105,
    );
  }
});

it("discards malformed, compressed, multi-question and response packets", () => {
  const q = question(["service", ...domain.split(".")]);
  for (const [offset, byte] of [
    [2, 128],
    [2, 2],
    [5, 2],
    [7, 1],
    [12, 192],
    [12, 64],
  ] as const) {
    const bad = Buffer.from(q);
    bad[offset] = byte;
    expect(answerProjectMiss(bad, domain)).toBeUndefined();
  }
  for (let n = 0; n < q.length - 11; n++)
    expect(answerProjectMiss(q.subarray(0, n), domain)).toBeUndefined();
});

it("returns actual NXDOMAIN to a UDP client without answering for customer or Internet names", async () => {
  const socket = projectDnsSocket(domain);
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  try {
    const resolver = new Resolver({ timeout: 700, tries: 1 });
    resolver.setServers(["127.0.0.1:" + socket.address().port]);
    await expect(
      resolver.resolve4("missing.n-one." + domain),
    ).rejects.toMatchObject({ code: "ENOTFOUND" });
    await expect(
      resolver.resolve6("other.n-two." + domain),
    ).rejects.toMatchObject({ code: "ENOTFOUND" });
    await expect(
      resolver.resolve4("app.customer.internal"),
    ).rejects.toMatchObject({ code: "EREFUSED" });
    await expect(resolver.resolve4("example.com")).rejects.toMatchObject({
      code: "EREFUSED",
    });
  } finally {
    socket.close();
  }
});
