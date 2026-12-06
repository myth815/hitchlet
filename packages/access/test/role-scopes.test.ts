import { describe, expect, it } from "vitest";
import { roleScopes } from "@hitchlet/access";

describe("access role scopes", () =>
{
    it("preserves each role's credential scope ceiling", () =>
    {
        expect(roleScopes("viewer")).toEqual([
            "tickets:read",
            "images:read",
            "events:read",
        ]);
        expect(roleScopes("consumer")).toEqual([
            "tickets:read",
            "tickets:write",
            "images:read",
            "events:read",
        ]);
        expect(roleScopes("operator")).toEqual(roleScopes("admin"));
        expect(roleScopes("operator")).toContain("tickets:revoke");
    });
});
