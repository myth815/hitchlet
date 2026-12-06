import { describe, expect, it } from "vitest";
import {
  RequestAdmission,
  type AcquireReceipt,
  type AdmissionCommitCommand,
  type AdmissionCommitOutcome,
  type PreparedAdmission,
} from "../src/index.js";

const request = {
  image: { versionId: "00000000-0000-4000-8000-000000000001" },
  resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
  networkProfileId: "00000000-0000-4000-8000-000000000002",
};

const prepared: PreparedAdmission = {
  contract: {} as PreparedAdmission["contract"],
  versionId: "image-version",
  networkRevisionId: "network-revision",
  frozen: {},
  observedAtMs: 1_700_000_000_000,
  commitFacts: {
    consumerId: "consumer",
    consumerVersion: 1,
    maxQueued: 3,
    quotaSnapshot: {},
    networkProfileId: "network-profile",
    denyRevisionId: "deny-revision",
    storageGrants: [],
  },
};

function createPort() {
  const receipts = new Map<string, AcquireReceipt>();
  const calls = { prepares: 0, candidates: 0, commits: 0, rejections: 0 };
  return {
    calls,
    port: {
      now: () => 1_700_000_000_000,
      id: () => "ticket-1",
      prepare: async () => {
        calls.prepares++;
        return prepared;
      },
      receipt: async (_consumerId: string, key: string) => receipts.get(key),
      reject: async (
        _consumerId: string,
        key: string,
        requestHash: string,
        code: string,
      ) => {
        calls.rejections++;
        const receipt: AcquireReceipt = {
          requestHash,
          ticketId: null,
          rejectedCode: code,
        };
        receipts.set(key, receipt);
        return receipt;
      },
      candidates: async () => {
        calls.candidates++;
        return [
          {
            nodeId: "node-1",
            decision: {
              matches: true,
              environmentMatches: true,
              reasonCodes: [],
            },
          },
        ];
      },
      commit: async ({ command }: { command: AdmissionCommitCommand }) => {
        calls.commits++;
        receipts.set(command.key, {
          requestHash: command.requestHash,
          ticketId: command.ticketId,
        });
        return { kind: "created" as const, ticketId: command.ticketId };
      },
      queued: () => undefined,
    },
    receipts,
  };
}

describe("RequestAdmission", () => {
  it("replays the original accepted receipt without preparing or committing again", async () => {
    const fixture = createPort();
    const requestAdmission = new RequestAdmission(fixture.port);

    await expect(
      requestAdmission.acquire("consumer", "same-key", request),
    ).resolves.toEqual({
      ticketId: "ticket-1",
      phase: "queued",
      replayed: false,
    });
    await expect(
      requestAdmission.acquire("consumer", "same-key", request),
    ).resolves.toEqual({
      ticketId: "ticket-1",
      phase: "queued",
      replayed: true,
    });
    expect(fixture.calls).toEqual({
      prepares: 1,
      candidates: 1,
      commits: 1,
      rejections: 0,
    });
  });

  it("previews eligibility without committing a Ticket", async () => {
    const fixture = createPort();
    const result = await new RequestAdmission(fixture.port).preview(
      "consumer",
      request,
    );

    expect(result).toMatchObject({
      observedAtMs: 1_700_000_000_000,
      capacityGuaranteed: false,
      eligibleNodeIds: ["node-1"],
    });
    expect(fixture.calls).toEqual({
      prepares: 1,
      candidates: 1,
      commits: 0,
      rejections: 0,
    });
  });

  it("passes only an explicitly requested automatic lease horizon to the transaction", async () => {
    const fixture = createPort();
    const commands: unknown[] = [];
    fixture.port.commit = async ({
      command,
    }: {
      command: AdmissionCommitCommand;
    }): Promise<AdmissionCommitOutcome> => {
      commands.push(command);
      return { kind: "created", ticketId: command.ticketId };
    };
    await new RequestAdmission(fixture.port).acquire(
      "consumer",
      "automatic-default",
      request,
      { automaticLease: true },
    );
    expect(commands[0]).toMatchObject({
      frozenSelection: { automaticLease: true },
    });
    expect(commands[0]).not.toHaveProperty(
      "frozenSelection.automaticLeaseHorizonSeconds",
    );

    const explicit = {
      ...prepared,
      commitFacts: {
        ...prepared.commitFacts,
        automaticLeaseHorizonSeconds: 7_200,
      },
    };
    fixture.port.prepare = async () => explicit;
    await new RequestAdmission(fixture.port).acquire(
      "consumer",
      "automatic-explicit",
      request,
      { automaticLease: true },
    );
    expect(commands[1]).toMatchObject({
      frozenSelection: {
        automaticLease: true,
        automaticLeaseHorizonSeconds: 7_200,
      },
    });
  });
});
