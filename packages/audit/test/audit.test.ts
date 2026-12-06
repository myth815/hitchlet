import { describe, expect, it } from "vitest";
import {
    decideCommandReplay,
    managementCommandReceipt,
    managementReviewDetails,
    type ManagementCommandRecord,
} from "../src/index.js";

describe("management audit policy", () =>
{
    it("executes once and then replays only a completed matching command", () =>
    {
        expect(
            decideCommandReplay("hash", {
                requestHash: "hash",
                responseAvailable: false,
            }, true),
        ).toEqual({ kind: "execute" });
        expect(
            decideCommandReplay("hash", {
                requestHash: "hash",
                responseAvailable: true,
            }, false),
        ).toEqual({ kind: "replay" });
        expect(
            decideCommandReplay("hash", {
                requestHash: "other",
                responseAvailable: true,
            }, false),
        ).toEqual({ kind: "conflict" });
        expect(
            decideCommandReplay("hash", {
                requestHash: "hash",
                responseAvailable: false,
            }, false),
        ).toEqual({ kind: "unknown" });
    });

    it("keeps an unknown outcome explicit in its receipt and investigation", () =>
    {
        const record: ManagementCommandRecord = {
            key: "key",
            path: "profile",
            responseAvailable: false,
            responseStatus: null,
            createdAtMs: 10,
            reviewedAtMs: null,
        };
        expect(managementCommandReceipt(record)).toMatchObject({
            state: "unknown",
            status: null,
            reviewedAtMs: null,
        });
        expect(managementReviewDetails({ key: "key" }).conclusion).toContain(
            "original outcome remains unchanged",
        );
    });
});
