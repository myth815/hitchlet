import { describe, expect, it, vi } from "vitest";
import { probeDirectDocker } from "@hitchlet/provider-docker/probe";

describe("native Docker evidence probe", () => {
  it("uses native Engine endpoints and normalizes identity and capacity", async () => {
    const urls: string[] = [];
    const payloads: Record<string, unknown> = {
      "info": {
        ID: "engine-id",
        OSType: "linux",
        OperatingSystem: "Docker Desktop",
        Architecture: "aarch64",
        NCPU: 2,
        MemTotal: 2_053_578_752,
      },
      "version": {
        Version: "29.5.2",
        ApiVersion: "1.54",
        MinAPIVersion: "1.40",
        Arch: "arm64",
      },
      "containers/json?all=true": [
        {
          Id: "external-container",
          Labels: { "io.hitchlet.lookalike": "true" },
        },
      ],
    };
    const send = vi.fn(async ({ path: url }: { path: string }) => {
        urls.push(url);
        const key = Object.keys(payloads).find((suffix) =>
          url.endsWith(suffix),
        );
        if (!key) throw new Error("Unexpected probe URL");
        return new Response(JSON.stringify(payloads[key]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
    });
    const evidence = await probeDirectDocker({ send }, "engine-id");
    expect(evidence).toMatchObject({
      engineId: "engine-id",
      dockerVersion: "29.5.2",
      distribution: "Docker Desktop",
      apiVersion: "1.54",
      minimumApiVersion: "1.40",
      transport: "ssh",
      architecture: "arm64",
      cpuCount: 2,
      unmanagedContainerCount: 1,
    });
    expect(urls).toEqual(["info", "version", "containers/json?all=true"]);
    await expect(probeDirectDocker({ send }, "wrong-engine")).rejects.toThrow(/different Engine/);
  });
  it("rejects mismatched architecture evidence", async () => {
    const payloads = [
      {
        ID: "engine",
        OSType: "linux",
        Architecture: "x86_64",
        NCPU: 2,
        MemTotal: 4096,
      },
      {
        Version: "29",
        ApiVersion: "1.54",
        MinAPIVersion: "1.40",
        Arch: "arm64",
      },
      [],
    ];
    await expect(probeDirectDocker({
      send: async () => Response.json(payloads.shift()),
    })).rejects.toThrow(/incomplete/);
  });
});
