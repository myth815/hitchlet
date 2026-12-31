import { expect, it, vi } from "vitest";
import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import type { CheckoutContentPort } from "@hitchlet/sqlite/checkout-storage";
import {
  createCheckoutContentSelection,
  CheckoutContentProviderUnsupported,
  CheckoutContentSourceOffline,
  CheckoutContentPrivateRepresentation,
  offlineProbeFailure,
} from "../src/bootstrap/providers/runtime/checkout-content-selection.js";
const owner = "owner",
  resource = { kind: "version" as const, versionId: "version" };
const unsupported = () =>
  new CheckoutStorageError(
    "storage_content_unsupported",
    "checkout_registry_guest_filesystem_unsupported",
  );
function port(error?: Error): CheckoutContentPort {
  return {
    read: vi.fn(async () => {
      throw error ?? unsupported();
    }),
    export: vi.fn(async () => {
      if (error) throw error;
      return {
        metadata: {
          fileName: "retained.tar",
          contentType: "application/x-tar",
          representation: "native-closure",
          acceptRanges: false,
        },
        body: new ReadableStream({
          start(c) {
            c.close();
          },
        }),
      };
    }),
  };
}
it("exports independently verified alternate when original source is offline, without pretending Registry filesystem browsing exists", async () => {
  const source = port(new CheckoutContentSourceOffline("device_offline")),
    registry = port(),
    content = createCheckoutContentSelection([source], registry);
  const result = await content.export(owner, resource, []);
  expect(result.metadata.representation).toBe("native-closure");
  expect(registry.export).toHaveBeenCalledOnce();
  await expect(
    content.read(owner, "version", { kind: "directory", resource }, []),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  const retired = createCheckoutContentSelection(
    [port(new CheckoutContentProviderUnsupported("local_replica_missing"))],
    registry,
  );
  await expect(
    retired.read(owner, "version", { kind: "directory", resource }, []),
  ).rejects.toMatchObject({ code: "storage_content_unsupported" });
});
it("never bypasses source authority, integrity, malformed path or unknown helper errors", async () => {
  for (const failure of [
    new CheckoutStorageError("storage_unavailable", "engine_identity_changed"),
    new CheckoutStorageError(
      "storage_content_unsupported",
      "invalid_native_archive_path",
    ),
    Error("unconfirmed helper mutation"),
  ]) {
    const registry = port(),
      content = createCheckoutContentSelection([port(failure)], registry);
    await expect(content.export(owner, resource, [])).rejects.toBe(failure);
    expect(registry.export).not.toHaveBeenCalled();
  }
  const source = port(new CheckoutContentSourceOffline("device_offline"));
  const missing = port(unsupported());
  await expect(
    createCheckoutContentSelection([source], missing).export(
      owner,
      resource,
      [],
    ),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
});
it("only classifies explicit offline transport on readonly preflight, not host identity/auth/authorization failures", () => {
  expect(
    offlineProbeFailure(
      Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" }),
    ),
  ).toBe(true);
  expect(offlineProbeFailure(Error("Device channel is offline"))).toBe(true);
  for (const error of [
    Error("Invalid SSH host identity"),
    Error("All configured authentication methods failed"),
    Error("Frozen Docker connection is unavailable"),
    new CheckoutStorageError(
      "storage_unavailable",
      "replica_integrity_changed",
    ),
  ])
    expect(offlineProbeFailure(error)).toBe(false);
});

it("private native representation stays a distinct unsupported consumer result even if local source is offline", async () => {
  const native = port(new CheckoutContentSourceOffline("device_offline")),
    refusal = new CheckoutContentPrivateRepresentation(
      "checkout_vhdx_portable_export_unsupported",
    ),
    registry = port(refusal);
  await expect(
    createCheckoutContentSelection([native], registry).export(
      owner,
      resource,
      [],
    ),
  ).rejects.toBe(refusal);
});
