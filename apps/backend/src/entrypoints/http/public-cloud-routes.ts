import {
    SavePublicCloudAccountSchema,
    type PublicCloudAccount,
    type PublicCloudAccountsView,
} from "@hitchlet/contracts/admin";
import type { PublicCloudAccounts } from "@hitchlet/inventory";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { parseInput } from "./requests.js";

/** Identifies a configured cloud account in a route. */
interface AccountParams
{
    /** Stable account identifier. */
    readonly accountId: string;
}

const accountId: z.ZodType<AccountParams> = z.object({ accountId: z.uuid() });

/**
 * Installs administrator-only routes for cloud account configuration.
 * @param app - Controller HTTP server.
 * @param service - Cloud account service.
 * @param requireAdmin - Existing administrator and CSRF authorization.
 * @remarks Credential writes use the account version and avoid the management journal, which captures request bodies.
 */
export function registerPublicCloudRoutes(
    app: FastifyInstance,
    service: PublicCloudAccounts,
    requireAdmin: (request: FastifyRequest, write?: boolean) => Promise<unknown>,
): void
{
    /**
     * Reads public account configuration.
     * @param request - Administrator request.
     * @param reply - HTTP reply.
     * @returns The current configuration.
     */
    async function list(request: FastifyRequest, reply: FastifyReply): Promise<PublicCloudAccountsView>
    {
        await requireAdmin(request);
        reply.header("Cache-Control", "no-store");
        return service.list();
    }

    /**
     * Updates one account and its write-only credentials.
     * @param request - Administrator request.
     * @param reply - HTTP reply.
     * @returns The saved public account metadata.
     */
    async function save(request: FastifyRequest, reply: FastifyReply): Promise<PublicCloudAccount>
    {
        await requireAdmin(request, true);
        reply.header("Cache-Control", "no-store");
        const params: AccountParams = parseInput(accountId, request.params);
        return service.save(params.accountId, parseInput(SavePublicCloudAccountSchema, request.body));
    }

    app.get("/v1/cloud-accounts", list);
    app.put("/v1/cloud-accounts/:accountId", save);
}
