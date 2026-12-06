import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
    HostAgents,
    type HostAgentRepository,
} from "@hitchlet/inventory";
import type { HostPairingRequest, HostEnrollRequest } from "@hitchlet/contracts/internal";

/**
 * Exercises pairing and enrollment without a database adapter.
 */
async function createsHashedPairingAndEnrollmentCredentials(): Promise<void>
{
    const agentId: string = randomUUID();
    const machineId: string = randomUUID();
    const installationId: string = randomUUID();
    let pairingHash: string = "";
    let credentialHash: string = "";
    const repository: HostAgentRepository = {
        pair: async (
            _input: HostPairingRequest,
            tokenHash: string,
        ): Promise<Record<string, unknown>> =>
        {
            pairingHash = tokenHash;
            return {
                agentId,
                machineId,
                installationId,
                controllerEpoch: 1,
                expiresAt: "2026-12-06T12:00:00.000Z",
            };
        },
        enroll: async (
            input: HostEnrollRequest,
            hash: string,
        ): Promise<Record<string, unknown>> =>
        {
            credentialHash = hash;
            return {
                agentId: input.agentId,
                machineId: input.machineId,
                installationId: input.installationId,
                controllerEpoch: 1,
                sessionEpoch: 0,
            };
        },
        start: async (): Promise<unknown> => ({}),
        heartbeat: async (): Promise<unknown> => ({}),
        revoke: async (): Promise<void> => undefined,
        session: async (): Promise<unknown> => ({}),
        view: async (): Promise<unknown> => ({}),
        snapshot: async (): Promise<unknown> => null,
    };
    const service: HostAgents = new HostAgents(repository, () => 1_000);
    const input: HostPairingRequest = {
        machineId,
        hostIdentity: randomUUID(),
        reason: "unit test",
    };
    const paired: Awaited<ReturnType<HostAgents["pair"]>> = await service.pair(input, randomUUID(), randomUUID());
    const enrollment: HostEnrollRequest = {
        agentId,
        machineId,
        installationId,
        hostIdentity: input.hostIdentity,
        pairingToken: paired.pairingToken,
        hostOs: "linux",
        architecture: "amd64",
        protocolVersion: 1,
        role: "physical_host",
    };
    const enrolled: Awaited<ReturnType<HostAgents["enroll"]>> = await service.enroll(enrollment);
    expect(pairingHash).toBe(
        createHash("sha256").update(paired.pairingToken).digest("hex"),
    );
    expect(credentialHash).toBe(
        createHash("sha256").update(enrolled.credential).digest("hex"),
    );
    expect(paired.pairingToken).not.toBe(pairingHash);
    expect(enrolled.credential).not.toBe(credentialHash);
}

it(
    "keeps plaintext pairing and host credentials out of persistence",
    createsHashedPairingAndEnrollmentCredentials,
);
