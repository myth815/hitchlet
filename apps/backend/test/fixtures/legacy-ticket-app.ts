import type { FastifyInstance } from "fastify";
import { buildApp, type AppRuntime } from "../../src/bootstrap/app.js";
import type { Config } from "../../src/bootstrap/config.js";
import { createLegacyTicketProtocolFixture } from "./legacy-ticket-fixture-routes.js";

/**
 * Builds the isolated lower-level Ticket and Lease HTTP fixture.
 * @param config - Configuration for the in-process controller.
 * @param runtime - Isolated persistence and runtime effects.
 * @returns A controller with fixture routes added.
 */
export function buildLegacyTicketFixtureApp(
  config: Config,
  runtime: AppRuntime = {},
): Promise<FastifyInstance> {
  return buildApp(config, {
    ...runtime,
    ...(runtime.storage
      ? {
          ticketProtocolFixture: createLegacyTicketProtocolFixture(
            runtime.storage,
          ),
        }
      : {}),
  });
}
