// @vitest-environment jsdom
import { HitchletClient, type ListedSourceArtifact } from "@hitchlet/sdk";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ArtifactSourcesWorkspace } from "./ArtifactSourcesWorkspace.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("filters readable artifact details and suppresses registry identifiers", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  }).artifactSources;
  const digest = `sha256:${"a".repeat(64)}`;
  const tool: ListedSourceArtifact = {
    sourceId: "ghcr",
    repository: "myth815/probe",
    kind: "tool-pack",
    reference: digest,
    digest,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    sizeBytes: 128,
    metadata: {
      name: "验收工具",
      version: "1.4.0",
      architectures: ["arm64"],
      description: "缓存验证",
    },
  };
  vi.spyOn(client, "listForDisplay").mockResolvedValue({
    sources: [],
    artifacts: [
      tool,
      {
        ...tool,
        repository: "example/image",
        kind: "docker-image",
        reference: "2.0.0",
        metadata: { architectures: ["amd64"] },
      },
    ],
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <ArtifactSourcesWorkspace client={client} onUnauthorized={vi.fn()} />,
      ),
    );
    const table = host.querySelector("table")!;
    expect(table.textContent).toContain("验收工具");
    expect(table.textContent).toContain("1.4.0");
    expect(table.textContent).toContain("ARM64");
    expect(table.textContent).not.toContain("sha256:");
    expect(table.textContent).not.toContain("myth815/probe");
    expect(host.textContent).not.toContain("编辑源");

    const search = host.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(search, "缓存 ARM64");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(table.querySelectorAll("tbody th")).toHaveLength(1);
    const type = host.querySelector<HTMLSelectElement>(
      'select[aria-label="筛选制品类型"]',
    )!;
    await act(async () => {
      type.value = "docker-image";
      type.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(table.textContent).toContain("没有匹配的制品");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
