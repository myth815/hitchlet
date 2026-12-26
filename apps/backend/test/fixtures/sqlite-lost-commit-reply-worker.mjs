import { parentPort } from "node:worker_threads";

const commits = new Set();
parentPort.on("message", ({ id, command }) => {
  if (command.kind === "foundation-ticket-commit") commits.add(id);
});

const reply = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (message) => {
  if (commits.delete(message.id) && message.result?.state === "committed") {
    process.exit(0);
  }
  reply(message);
};

await import(
  new URL("./worker.js", import.meta.resolve("@hitchlet/sqlite")).href
);
