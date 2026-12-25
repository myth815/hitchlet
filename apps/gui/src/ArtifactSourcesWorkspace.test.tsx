// @vitest-environment jsdom
import { HitchletClient, type ListedSourceArtifact } from "@hitchlet/sdk";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ArtifactSourcesWorkspace } from "./ArtifactSourcesWorkspace.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const source = {
  id: "registry",
  name: "Registry",
  origin: "http://127.0.0.1:15000",
  cacheOrigin: null,
  version: 1,
  hasCredential: true,
};

it("downloads the selected VM platform by its own manifest digest", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  }).artifactSources;
  const linux: ListedSourceArtifact = {
    sourceId: "registry",
    repository: "example/desktop",
    kind: "vm-template",
    reference: "linux",
    digest: `sha256:${"a".repeat(64)}`,
    sizeBytes: 128,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    templateFileName: "linux.tar",
    metadata: {
      name: "desktop",
      version: "1.0",
      platforms: [{ os: "linux", architecture: "amd64" }],
    },
  };
  const windows: ListedSourceArtifact = {
    ...linux,
    reference: "windows",
    digest: `sha256:${"b".repeat(64)}`,
    templateFileName: "windows.tar.gz",
    metadata: {
      ...linux.metadata,
      platforms: [{ os: "windows", architecture: "amd64" }],
    },
  };
  const { templateFileName: _, ...index } = linux;
  vi.spyOn(client, "listForDisplay").mockResolvedValue({
    sources: [source],
    artifacts: [
      linux,
      windows,
      { ...index, reference: "index", digest: `sha256:${"c".repeat(64)}` },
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
    expect(host.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(host.querySelectorAll("a[download]")).toHaveLength(2);
    const select = host.querySelector<HTMLSelectElement>(
      'select[aria-label="筛选操作系统"]',
    )!;
    await act(async () => {
      select.value = "windows";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const links = host.querySelectorAll<HTMLAnchorElement>("a[download]");
    expect(links).toHaveLength(1);
    expect(new URL(links[0]!.href).searchParams.get("digest")).toBe(
      windows.digest,
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shows the manifest for host prewarm and the separate disk digest for a Windows VM lease", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  }).artifactSources;
  const manifest = "sha256:" + "2".repeat(64);
  const disk = "sha256:" + "3".repeat(64);
  vi.spyOn(client, "listForDisplay").mockResolvedValue({
    sources: [source],
    artifacts: [
      {
        sourceId: source.id,
        repository: "tools/lyra",
        kind: "tool-pack",
        reference: "dev",
        digest: manifest,
        windowsToolDiskDigest: disk,
        sizeBytes: 256,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        metadata: {
          name: "Lyra",
          platforms: [{ os: "windows", architecture: "amd64" }],
        },
      },
    ],
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <ArtifactSourcesWorkspace client={client} onUnauthorized={vi.fn()} />,
      ),
    );
    const details = host.querySelector("tbody details")!;
    expect(details.querySelector("summary")?.textContent).toBe("宿主预热");
    expect(
      [...details.querySelectorAll("code")].map(
        (element) => element.textContent,
      ),
    ).toEqual([
      `hitchlet tool prewarm ${source.origin} tools/lyra ${manifest}`,
      disk,
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("filters readable artifact details and suppresses registry identifiers", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  }).artifactSources;
  const digest = `sha256:${"a".repeat(64)}`;
  const tool: ListedSourceArtifact = {
    sourceId: "registry",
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
    sources: [source],
    artifacts: [
      tool,
      {
        ...tool,
        repository: "example/image",
        kind: "docker-image",
        reference: "2.0.0",
        metadata: {
          architectures: ["amd64", "arm64", "arm", "s390x", "ppc64le"],
        },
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
    expect(
      Array.from(table.querySelectorAll("tbody tr"), (row) =>
        Array.from(row.querySelectorAll(".architecture-badge"), (badge) => [
          badge.getAttribute("data-architecture"),
          badge.textContent,
        ]),
      ),
    ).toEqual([
      [["arm64", "ARM64"]],
      [
        ["amd64", "x86-64"],
        ["arm64", "ARM64"],
        ["arm", "ARM"],
        ["s390x", "S390X"],
        ["ppc64le", "PPC64LE"],
      ],
    ]);

    const architecture = host.querySelector<HTMLSelectElement>(
      'select[aria-label="筛选架构"]',
    )!;
    await act(async () => {
      architecture.value = "s390x";
      architecture.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(table.querySelector("tbody th")?.textContent).toBe("image");
    await act(async () => {
      architecture.value = "";
      architecture.dispatchEvent(new Event("change", { bubbles: true }));
    });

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
    const types = host.querySelector(
      '[role="tablist"][aria-label="制品类型"]',
    )!;
    expect(
      [...types.querySelectorAll("button")].map((tab) => tab.textContent),
    ).toEqual(["全部类型", "Docker 镜像", "工具包", "VM 模板"]);
    const docker = types.querySelectorAll("button")[1]!;
    await act(async () => {
      docker.click();
    });
    expect(docker.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector("table")?.textContent).toContain(
      "没有匹配的制品",
    );
    await act(async () => {
      docker.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(host.querySelector("table tbody th")?.textContent).toBe("验收工具");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shows one row per release with all architectures and filters the grouped rows", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  }).artifactSources;
  const pack: ListedSourceArtifact = {
    sourceId: "registry",
    repository: "example/bash",
    kind: "tool-pack",
    reference: "5.3.9-linux-arm64",
    digest: `sha256:${"b".repeat(64)}`,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    sizeBytes: 128,
    metadata: {
      name: "bash",
      version: "5.3.9",
      architectures: ["arm64"],
      platforms: [{ os: "darwin", architecture: "arm64" }],
    },
  };
  const release = pack.metadata!;
  vi.spyOn(client, "listForDisplay").mockResolvedValue({
    sources: [source],
    artifacts: [
      pack,
      {
        ...pack,
        reference: "5.3.9-linux-amd64",
        metadata: {
          ...release,
          architectures: ["amd64"],
          platforms: [{ os: "linux", architecture: "amd64" }],
          description: "交互式 Shell",
        },
      },
      { ...pack, reference: "stable-arm64" },
      {
        ...pack,
        reference: "5.2.0-linux-arm64",
        metadata: { ...release, version: "5.2.0" },
      },
      { ...pack, repository: "another/bash" },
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
    const rows = table.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain("交互式 Shell");
    expect(
      [...(rows[0]?.querySelectorAll(".architecture-badge") ?? [])].map(
        (pair) => [
          pair.querySelector("svg")?.getAttribute("data-platform-icon"),
          pair.textContent,
        ],
      ),
    ).toEqual([
      ["macos", "ARM64"],
      ["linux", "x86-64"],
    ]);
    expect(
      rows[0]
        ?.querySelector("[data-platform-icon=macos]")
        ?.closest(".architecture-badge")
        ?.getAttribute("aria-label"),
    ).toBe("macOS / ARM64");
    expect(rows[0]?.textContent).not.toContain("macOS");
    expect(rows[1]?.textContent).toContain("5.2.0");
    expect(rows[2]?.textContent).toContain("5.3.9");

    const architecture = host.querySelector<HTMLSelectElement>(
      'select[aria-label="筛选架构"]',
    )!;
    await act(async () => {
      architecture.value = "amd64";
      architecture.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(table.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(
      [...table.querySelectorAll("tbody .architecture-badge")].map(
        (badge) => badge.textContent,
      ),
    ).toEqual(["ARM64", "x86-64"]);

    const os = host.querySelector<HTMLSelectElement>(
      'select[aria-label="筛选操作系统"]',
    )!;
    await act(async () => {
      os.value = "darwin";
      os.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(architecture.value).toBe("");
    expect([...architecture.options].map((option) => option.value)).toEqual([
      "",
      "arm64",
    ]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("publishes the selected file and refreshes the remote catalogue", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  }).artifactSources;
  const artifact: ListedSourceArtifact = {
    sourceId: "registry",
    repository: "example/tool",
    kind: "tool-pack",
    reference: "1.0.0",
    digest: `sha256:${"b".repeat(64)}`,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    sizeBytes: 32,
  };
  vi.spyOn(client, "listForDisplay")
    .mockResolvedValueOnce({ sources: [source], artifacts: [] })
    .mockResolvedValueOnce({
      sources: [{ ...source, version: 2, origin: "https://new.example" }],
      artifacts: [],
    })
    .mockResolvedValue({ sources: [source], artifacts: [artifact] });
  const publishArtifact = vi
    .spyOn(client, "publish")
    .mockResolvedValue(artifact);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <ArtifactSourcesWorkspace client={client} onUnauthorized={vi.fn()} />,
      ),
    );
    const publish = host.querySelector<HTMLButtonElement>(
      ".artifact-actions button",
    )!;
    expect(publish.textContent).toBe("发布制品");
    expect(host.querySelector("form")).toBeNull();
    await act(async () => publish.click());
    const panel = host.querySelector(".resource-inspector")!;
    expect(publish.getAttribute("aria-expanded")).toBe("true");
    expect(panel.textContent).not.toContain("登记已有制品");
    const refresh = host.querySelector<HTMLButtonElement>(
      ".artifact-actions .secondary-button",
    )!;
    await act(async () => refresh.click());
    expect(panel.textContent).toContain(source.origin);
    const form = panel.querySelector<HTMLFormElement>(
      'form[aria-label="上传发布制品"]',
    )!;
    form.querySelector<HTMLInputElement>("input[name=repository]")!.value =
      "example/tool";
    form.querySelector<HTMLInputElement>("input[name=tag]")!.value = "1.0.0";
    form.querySelector<HTMLInputElement>("input[name=name]")!.value = "Probe";
    const file = new File(["disk"], "probe.ext4");
    const NativeFormData = window.FormData;
    const formData = vi
      .spyOn(window, "FormData")
      .mockImplementationOnce(function (element) {
        const fields = new NativeFormData(element);
        fields.set("file", file);
        return fields;
      });
    try {
      await act(async () =>
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
      );
    } finally {
      formData.mockRestore();
    }
    expect(publishArtifact).toHaveBeenCalledWith(
      "registry",
      {
        kind: "tool-pack",
        repository: "example/tool",
        tag: "1.0.0",
        fileName: "probe.ext4",
        declaration: { name: "Probe", version: "1.0.0", architecture: "amd64" },
      },
      file,
      source.version,
    );
    expect(host.querySelector(".resource-inspector")).toBeNull();
    expect(host.querySelector("tbody th")?.textContent).toBe("tool");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("allows reloading the catalogue after the Registry source is configured", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  }).artifactSources;
  vi.spyOn(client, "listForDisplay")
    .mockResolvedValueOnce({ sources: [], artifacts: [] })
    .mockResolvedValueOnce({ sources: [source], artifacts: [] });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <ArtifactSourcesWorkspace client={client} onUnauthorized={vi.fn()} />,
      ),
    );
    expect(host.textContent).toContain(
      "请在 Hitchlet 根节点的配置中设置制品 Registry。",
    );
    const publish = host.querySelector<HTMLButtonElement>(
      ".artifact-actions .primary-button",
    )!;
    expect(publish.disabled).toBe(true);
    const refresh = host.querySelector<HTMLButtonElement>(
      ".artifact-actions .secondary-button",
    )!;
    expect(refresh.textContent).toBe("刷新制品");
    await act(async () => {
      refresh.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.textContent).not.toContain(
      "请在 Hitchlet 根节点的配置中设置制品 Registry。",
    );
    expect(publish.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
