// @vitest-environment jsdom
import { HitchletClient, type AuthenticatedPrincipal } from "@hitchlet/sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageSetup } from "./ImageSetup.js";
import type { ManagementUI } from "./ManagementUI.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = `sha256:${"a".repeat(64)}`;
const artifactRef = `registry.test/image@${digest}`;
const principal: AuthenticatedPrincipal = {
  consumerId: id(1),
  role: "admin",
  scopes: ["tickets:read", "tickets:write", "tickets:revoke", "images:read"],
  source: "session",
};
type Version = Awaited<
  ReturnType<HitchletClient["admin"]["imageVersions"]>
>[number];
const roots: Array<{ root: Root; host: HTMLDivElement }> = [];

afterEach(async () => {
  for (const { root, host } of roots.splice(0)) {
    await act(async () => root.unmount());
    host.remove();
  }
});

function version(versionId: string, status: Version["status"]): Version {
  return {
    id: versionId,
    imageId: id(2),
    imageName: "Linux runtime",
    description: "fixture",
    version: `v-${status}`,
    status,
    entityVersion: 7,
    createdAtMs: 1,
    updatedAtMs: 2,
    publishedAtMs: status === "published" ? 2 : null,
    artifacts: [],
  };
}

function baseClient(versions: Version[]) {
  const client = new HitchletClient("https://images.test", {
    fetch: async () => Response.json([]),
  });
  vi.spyOn(client.admin, "imageVersions").mockResolvedValue(versions);
  vi.spyOn(client.admin, "nodes").mockResolvedValue([]);
  vi.spyOn(client.admin.management, "consumers").mockResolvedValue([]);
  vi.spyOn(client.admin.management, "operations").mockResolvedValue([]);
  return client;
}

async function mount(client: HitchletClient) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push({ root, host });
  let keys = 0;
  const ui: ManagementUI = {
    client,
    principal,
    disabled: false,
    action: async (_label, work) => {
      keys += 1;
      try {
        await work(`image-key-${keys}`);
        return true;
      } catch {
        return false;
      }
    },
  };
  await act(async () => {
    root.render(<ImageSetup {...ui} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return host;
}

function selectByLabel(host: HTMLElement, label: string) {
  const wrapper = [...host.querySelectorAll("label")].find((item) =>
    item.textContent?.trim().startsWith(label),
  );
  const select = wrapper?.querySelector("select");
  if (!select) throw new Error(`Missing select ${label}`);
  return select;
}

function inputByLabel(host: HTMLElement, label: string) {
  const wrapper = [...host.querySelectorAll("label")].find((item) =>
    item.textContent?.trim().startsWith(label),
  );
  const input = wrapper?.querySelector("input, textarea");
  if (!input) throw new Error(`Missing field ${label}`);
  return input as HTMLInputElement | HTMLTextAreaElement;
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function setField(
  field: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    const proto = Object.getPrototypeOf(field) as object;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickButton(host: HTMLElement, text: string) {
  const found = [...host.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  if (!found) throw new Error(`Missing button ${text}`);
  await act(async () => {
    found.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function submitForm(host: HTMLElement) {
  const form = host.querySelector<HTMLFormElement>("form")!;
  await act(async () => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("ImageSetup", () => {
  it("offers only editable draft versions for adding artifacts and clears a non-draft target", async () => {
    const draftId = id(10);
    const validatingId = id(11);
    const publishedId = id(12);
    const client = baseClient([
      version(draftId, "draft"),
      version(validatingId, "validating"),
      version(publishedId, "published"),
    ]);
    const addArtifact = vi
      .spyOn(client.admin.inventory, "addArtifact")
      .mockResolvedValue({
        artifactId: id(13),
        versionId: draftId,
        digest,
        architecture: "amd64",
      });
    const host = await mount(client);
    const mode = selectByLabel(host, "登记操作");
    await choose(mode, "version");
    const target = selectByLabel(host, "已有镜像/版本");
    await choose(target, validatingId);
    await choose(mode, "artifact");
    expect(target.value).toBe("");
    expect([...target.options].map((option) => option.value)).toEqual([
      "",
      draftId,
    ]);
    await submitForm(host);
    expect(addArtifact).not.toHaveBeenCalled();

    await choose(target, draftId);
    await setField(inputByLabel(host, "OCI manifest 固定引用"), artifactRef);
    await submitForm(host);
    expect(addArtifact).toHaveBeenCalledWith(
      draftId,
      expect.objectContaining({ artifactRef, digest }),
      "image-key-2",
    );
  });

  it("keeps the retire selection separate from the registration target and uses the selected entityVersion", async () => {
    const draftId = id(20);
    const publishedId = id(21);
    const client = baseClient([
      version(draftId, "draft"),
      version(publishedId, "published"),
    ]);
    const retire = vi
      .spyOn(client.admin.management, "retire")
      .mockResolvedValue({ id: publishedId, version: 8 });
    const host = await mount(client);
    const mode = selectByLabel(host, "登记操作");
    await choose(mode, "artifact");
    const target = selectByLabel(host, "已有镜像/版本");
    await choose(target, draftId);
    const retireVersion = selectByLabel(host, "版本");
    await choose(retireVersion, publishedId);
    await setField(inputByLabel(host, "理由"), "superseded");
    await clickButton(host, "按当前entityVersion退役");
    expect(target.value).toBe(draftId);
    expect(retire).toHaveBeenCalledWith(
      publishedId,
      7,
      "superseded",
      "image-key-1",
    );
  });
});
