import type { DeviceVmRuntime } from "./device-vm-runtime.js";
import type { z } from "zod";
import {
  NodeRuntimeConfigSchema,
  TartNodeRuntimeConfigSchema,
  type HyperVNodeRuntimeConfigSchema,
} from "@hitchlet/contracts/admin";
import {
  RuntimeAgentHttpTransport,
  RuntimeNetworkHttpClient,
  type RuntimeAgentJsonTransport,
  type RuntimeNetworkCredentials,
  type RuntimeNetworkStream,
} from "@hitchlet/runtime-client";
import {
  readTartRuntimeFacts,
  TartRuntimeHttpClient,
} from "@hitchlet/provider-tart/runtime-client";
import type { TartRuntimeCheckout } from "@hitchlet/contracts/internal";

type SecretReader = { get(ref: string): Promise<string> };
const TART_FACTS_TIMEOUT_MS = 30_000;
type RuntimeAgentProfile = Readonly<{
  runtimeAgent: z.infer<typeof NodeRuntimeConfigSchema>["runtimeAgent"];
}>;

export type TartFactsForRevisionInput = Readonly<{
  installationId: string;
  runtimeIdentityId: string;
  connectionRevisionId: string;
  nodeId: string;
  config: Readonly<Record<string, unknown>>;
  storagePath?: string | undefined;
}>;
export type TartFactsForRevision = (
  input: TartFactsForRevisionInput,
) => ReturnType<typeof tartRuntimeFactsForNode>;

export function credentialLoader(
  profile: RuntimeAgentProfile,
  secrets: SecretReader,
  revalidateAccess?: () => Promise<void>,
): () => Promise<RuntimeNetworkCredentials> {
  const agent = profile.runtimeAgent;
  return async () => {
    const [token, ca, cert, key] = await Promise.all([
      secrets.get(agent.tokenSecretRef),
      secrets.get(agent.caSecretRef),
      secrets.get(agent.clientCertSecretRef),
      secrets.get(agent.clientKeySecretRef),
    ]);
    if (revalidateAccess) await revalidateAccess();
    return {
      token,
      ca: Buffer.from(ca),
      cert: Buffer.from(cert),
      key: Buffer.from(key),
    };
  };
}

/** Shared versioned credential loader; secrets never enter command payloads. */
export function runtimeClient(
  profile: z.infer<typeof NodeRuntimeConfigSchema>,
  secrets: SecretReader,
  dialHost?: string,
  networkStream?: RuntimeNetworkStream,
) {
  const agent = profile.runtimeAgent;
  return new RuntimeNetworkHttpClient({
    baseUrl: agent.baseUrl,
    ...(networkStream && { networkStream }),
    ...(dialHost === undefined ? {} : { dialHost }),
    loadCredentials: credentialLoader(profile, secrets),
  });
}

/** Bounded Runtime HTTP transport with the current approved credentials. */
export function runtimeAgentTransport(
  profile: RuntimeAgentProfile | z.infer<typeof HyperVNodeRuntimeConfigSchema>,
  secrets: SecretReader,
  timeoutMs?: number,
  revalidateAccess?: () => Promise<void>,
  dialHost?: string,
) {
  const runtimeAgent = profile.runtimeAgent;
  if (!runtimeAgent) throw Error("Hyper-V device transport unavailable");
  return new RuntimeAgentHttpTransport({
    baseUrl: runtimeAgent.baseUrl,
    ...(dialHost === undefined ? {} : { dialHost }),
    loadCredentials: credentialLoader(
      { runtimeAgent },
      secrets,
      revalidateAccess,
    ),
    timeoutMs,
  });
}

/** Current secret refs come from the exact Node profile; the caller supplies frozen identity/deadline. */
export function createTartRuntimeClient(
  input: Readonly<{
    profile: z.infer<typeof TartNodeRuntimeConfigSchema>;
    secrets: SecretReader;
    installationId: string;
    runtimeIdentityId: string;
    expectedNativeRuntimeNamespaceId?: string;
    controllerEpoch: number;
    deadlineMs: number | (() => Promise<number>);
    checkout?: TartRuntimeCheckout;
    revalidateAccess?: () => Promise<void>;
    now?: () => number;
  }>,
  transport?: RuntimeAgentJsonTransport,
): TartRuntimeHttpClient {
  const now = input.now ?? Date.now;
  if (typeof input.deadlineMs === "number" && input.deadlineMs <= now())
    throw new Error("Tart Runtime Agent action deadline has expired");
  return new TartRuntimeHttpClient({
    transport: transport ?? runtimeAgentTransport(input.profile, input.secrets),
    installationId: input.installationId,
    runtimeIdentityId: input.runtimeIdentityId,
    controllerEpoch: input.controllerEpoch,
    deadlineMs: input.deadlineMs,
    ...(input.expectedNativeRuntimeNamespaceId && {
      expectedNativeRuntimeNamespaceId: input.expectedNativeRuntimeNamespaceId,
    }),
    ...(input.checkout && { checkout: input.checkout }),
    ...(input.revalidateAccess && { revalidateAccess: input.revalidateAccess }),
    now,
  });
}

/** Read-only current facts for probe/discovery; the result is not node qualification. */
export function tartRuntimeFactsForNode(
  input: Readonly<{
    profile: z.infer<typeof TartNodeRuntimeConfigSchema>;
    secrets: SecretReader;
    installationId: string;
    runtimeIdentityId: string;
    storagePath?: string | undefined;
  }>,
  timeoutMs = TART_FACTS_TIMEOUT_MS,
  transportOverride?: RuntimeAgentJsonTransport,
) {
  const transport =
    transportOverride ??
    runtimeAgentTransport(input.profile, input.secrets, timeoutMs);
  return readTartRuntimeFacts(
    transport,
    input.installationId,
    input.runtimeIdentityId,
    timeoutMs,
    input.storagePath,
  );
}

export async function tartRuntimeFactsForRevision(
  input: TartFactsForRevisionInput,
  secrets: SecretReader,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
) {
  if (
    !input.installationId ||
    !input.runtimeIdentityId ||
    !input.connectionRevisionId ||
    !input.nodeId
  )
    throw new Error("Tart facts revision binding is required");
  const profileValue = input.config.runtimeProfile ?? input.config;
  const profile = TartNodeRuntimeConfigSchema.parse(profileValue);
  return tartRuntimeFactsForNode(
    {
      profile,
      secrets,
      installationId: input.installationId,
      runtimeIdentityId: input.runtimeIdentityId,
      storagePath: input.storagePath,
    },
    undefined,
    await devices?.forRevision(input.connectionRevisionId, "tart"),
  );
}

export type HyperVFactsForRevisionInput = TartFactsForRevisionInput;
export type HyperVFactsForRevision = (
  input: HyperVFactsForRevisionInput,
) => Promise<import("@hitchlet/contracts/internal").HyperVRuntimeFacts>;
export async function hyperVRuntimeFactsForNode(
  input: {
    profile: z.infer<typeof HyperVNodeRuntimeConfigSchema>;
    secrets: SecretReader;
    installationId: string;
    runtimeIdentityId: string;
    storagePath?: string | undefined;
  },
  timeoutMs = 30_000,
  transport?: RuntimeAgentJsonTransport,
) {
  const { readHyperVRuntimeFacts } = await import(
    "@hitchlet/provider-hyperv/runtime-client"
  );
  return readHyperVRuntimeFacts(
    transport ?? runtimeAgentTransport(input.profile, input.secrets, timeoutMs),
    input.installationId,
    input.runtimeIdentityId,
    timeoutMs,
    input.storagePath,
  );
}
export async function hyperVRuntimeFactsForRevision(
  input: HyperVFactsForRevisionInput,
  secrets: SecretReader,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
) {
  const { HyperVNodeRuntimeConfigSchema } = await import(
    "@hitchlet/contracts/admin"
  );
  const profile = HyperVNodeRuntimeConfigSchema.parse(
    input.config.runtimeProfile ?? input.config,
  );
  return hyperVRuntimeFactsForNode(
    {
      profile,
      secrets,
      installationId: input.installationId,
      runtimeIdentityId: input.runtimeIdentityId,
      storagePath: input.storagePath,
    },
    undefined,
    await devices?.forRevision(input.connectionRevisionId, "hyperv"),
  );
}
export async function createHyperVRuntimeClient(
  input: {
    profile: z.infer<typeof HyperVNodeRuntimeConfigSchema>;
    secrets: SecretReader;
    installationId: string;
    runtimeIdentityId: string;
    expectedNativeRuntimeNamespaceId?: string;
    controllerEpoch: number;
    deadlineMs: number | (() => Promise<number>);
    revalidateAccess?: () => Promise<void>;
  },
  transport?: RuntimeAgentJsonTransport,
) {
  const { HyperVRuntimeHttpClient } = await import(
    "@hitchlet/provider-hyperv/runtime-client"
  );
  const remaining =
    typeof input.deadlineMs === "number"
      ? input.deadlineMs - Date.now()
      : 240_000;
  if (remaining < 1) throw Error("Hyper-V Runtime deadline expired");
  const revalidateAccess = input.revalidateAccess;
  const boundTransport: RuntimeAgentJsonTransport | undefined =
    transport && revalidateAccess
      ? {
          async exchangeJson(path, payload, timeoutMs) {
            await revalidateAccess();
            return transport.exchangeJson(path, payload, timeoutMs);
          },
        }
      : transport;
  return new HyperVRuntimeHttpClient({
    transport:
      boundTransport ??
      runtimeAgentTransport(
        input.profile,
        input.secrets,
        remaining,
        input.revalidateAccess,
      ),
    installationId: input.installationId,
    runtimeIdentityId: input.runtimeIdentityId,
    ...(input.expectedNativeRuntimeNamespaceId
      ? {
          expectedNativeRuntimeNamespaceId:
            input.expectedNativeRuntimeNamespaceId,
        }
      : {}),
    controllerEpoch: input.controllerEpoch,
    deadlineMs: input.deadlineMs,
  });
}
