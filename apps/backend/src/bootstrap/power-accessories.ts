import { createSocket } from "node:dgram";
import type { WolRoute } from "@hitchlet/contracts/admin";
export function wakePacket(macAddress: string) {
  const mac = Buffer.from(macAddress.replaceAll(":", ""), "hex");
  return Buffer.concat([Buffer.alloc(6, 255), ...Array<Buffer>(16).fill(mac)]);
}

export async function sendLocalWol(route: WolRoute) {
  const socket = createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, route.interfaceAddress, resolve);
    });
    socket.setBroadcast(true);
    await new Promise<void>((resolve, reject) =>
      socket.send(
        wakePacket(route.macAddress),
        9,
        route.broadcastAddress,
        (error) => (error ? reject(error) : resolve()),
      ),
    );
  } finally {
    socket.close();
  }
}
