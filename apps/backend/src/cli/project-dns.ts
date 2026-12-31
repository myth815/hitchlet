import { readFile } from "node:fs/promises";
import { directoryConfig } from "../bootstrap/network/netbird-directory.js";
import { projectDnsSocket } from "../entrypoints/project-dns.js";

// This optional network-side listener receives only a directory configuration.
// It runs independently of the Controller, Runtime and the management relay.
const path = process.argv[2];
if (!path) throw Error("Supply the project directory configuration file");
const { domain, negativeResolver } = directoryConfig.parse(
  JSON.parse(await readFile(path, "utf8")),
);
if (!negativeResolver)
  throw Error("A dedicated project DNS address is required");
const socket = projectDnsSocket(domain);
socket.bind(negativeResolver.port, negativeResolver.ip);
