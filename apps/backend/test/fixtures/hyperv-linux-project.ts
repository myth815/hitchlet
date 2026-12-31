import { once } from "node:events";
import ssh2 from "ssh2";
import type { GuestProjectRequest } from "@hitchlet/contracts/internal";

export const relayProfile = {
  host: "192.0.2.100",
  username: "maint",
  hostKeyFingerprint: "SHA256:" + "a".repeat(43),
  passwordSecretRef: "secret:fixture",
};

// The guest command is simulated behind a real authenticated channel.
export async function guestChannel(
  privateKey: string,
  clientKey: () => string,
  currentOwner: () => string,
  execute: (body: GuestProjectRequest & { owner: string }) => unknown,
) {
  const commands: string[] = [];
  const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    client.on("authentication", (ctx) => {
      if (
        ctx.method === "publickey" &&
        ctx.username === "workspace" &&
        ctx.key.data.toString("base64") === clientKey().split(" ")[1]
      )
        ctx.accept();
      else ctx.reject();
    });
    client.on("ready", () =>
      client.on("session", (accept) => {
        accept().on("exec", (open, _reject, info) => {
          commands.push(info.command);
          const io = open();
          let body = "";
          io.on("data", (part: Buffer) => {
            body += part.toString();
          });
          io.on("end", () => {
            try {
              if (info.command.endsWith(" --check")) {
                io.write(currentOwner() + "\n");
              } else {
                io.write(JSON.stringify(execute(JSON.parse(body))) + "\n");
              }
              io.exit(0);
            } catch {
              io.exit(1);
            }
            io.end();
          });
        });
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw Error("Missing loopback endpoint");
  return {
    commands,
    endpoint: { host: "127.0.0.1", port: address.port },
    close: async () => {
      const closed = once(server, "close");
      server.close();
      await closed;
    },
  };
}
