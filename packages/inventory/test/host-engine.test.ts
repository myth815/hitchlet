import { describe, expect, it } from "vitest";
import { HostEngine } from "../src/index.js";

describe("Inventory host engine bindings", () =>
{
    it("keeps an identified Docker Engine separate from the Portainer adapter", () =>
    {
        const engine: HostEngine | undefined = HostEngine.fromBinding({
            backendKind: "docker",
            connectionRevisionId: "revision",
            engineId: "engine",
        });
        expect(engine?.describe()).toEqual({
            kind: "docker-engine",
            provider: "docker",
            connection: "verified",
        });
    });

    it.each(["hyperv", "tart"])("keeps the %s virtual machine engine unverified until the matching identity is known", (provider) =>
    {
        const engine: HostEngine | undefined = HostEngine.fromBinding({
            backendKind: provider,
            connectionRevisionId: "revision",
            engineId: null,
        });
        expect(engine?.describe()).toEqual({
            kind: "virtual-machine-engine",
            provider,
            connection: "unverified",
        });
    });

    it("does not infer a binding for a provider reported only by host discovery", () =>
    {
        expect(HostEngine.fromBinding({
            backendKind: "kvm",
            connectionRevisionId: null,
            engineId: null,
        })).toBeUndefined();
    });
});
