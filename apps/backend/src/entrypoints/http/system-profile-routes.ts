import type { FastifyInstance } from "fastify";
import {
  SystemProfileScopeSchema,
  SystemProfileSettingsSchema,
} from "@hitchlet/contracts/lease-monitoring";
import { z } from "zod";
import type { SystemProfileMonitor } from "../../workflows/manage-environment/system-profile-monitor.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import { parseInput } from "./requests.js";

const path = "/v1/admin/system-profiles/:scope/:id";
const target = z
  .object({ scope: SystemProfileScopeSchema, id: z.uuid() })
  .strict();
const window = z
  .object({
    since: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    until: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine(({ since, until }) => until >= since && until - since <= 604_800_000);

export function registerSystemProfileRoutes(
  app: FastifyInstance,
  profiles: SystemProfileMonitor,
  requireAdmin: IdentifyRequest,
): void {
  app.addHook("preClose", () => profiles.close());
  app.get(path, async (request, reply) => {
    await requireAdmin(request);
    const { scope, id } = parseInput(target, request.params);
    reply.header("Cache-Control", "no-store");
    return profiles.status(scope, id);
  });
  app.put(path, async (request, reply) => {
    await requireAdmin(request, true);
    const { scope, id } = parseInput(target, request.params);
    reply.header("Cache-Control", "no-store");
    return profiles.configure(
      scope,
      id,
      parseInput(SystemProfileSettingsSchema, request.body),
    );
  });
  app.get(path + "/samples", async (request, reply) => {
    await requireAdmin(request);
    const { scope, id } = parseInput(target, request.params);
    const { since, until } = parseInput(window, request.query);
    reply.header("Cache-Control", "no-store");
    return profiles.history(scope, id, since, until);
  });
}
