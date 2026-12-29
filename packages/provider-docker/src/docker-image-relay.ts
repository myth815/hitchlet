export type DockerImageTarget = Readonly<{
  ref: string;
  digest: string;
  architecture: string;
}>;

export type DockerRegistryOperation = Readonly<{
  operationId: string;
  stage: "manifest" | "pull" | "provision";
}>;

export type DockerRegistryDirectReceipt = DockerRegistryOperation &
  Readonly<{
    outcome: "completed" | "failed" | "cancelled";
    elapsedMs: number;
    fallback: boolean;
  }>;

/** Opens the registry inlet in the selected daemon’s network namespace. */
export interface DockerImageRelay {
  /** The daemon-native pinned reference remains usable after the inlet closes. */
  reference(target: DockerImageTarget): string;
  /** A source unavailable to the daemon, for example because credentials stay at the Controller. */
  requiresRelay?(target: DockerImageTarget): boolean;
  /** Whether a configured source may be reached through this inlet. */
  mayRelay?(target: DockerImageTarget): boolean;
  /** Reports the actual native attempt without introducing Engine requests. */
  reportDirect?(receipt: DockerRegistryDirectReceipt): void;
  withRegistry<T>(
    target: DockerImageTarget,
    signal: AbortSignal,
    use: (
      ref: string,
      headers?: Readonly<Record<string, string>>,
    ) => Promise<T>,
    operation?: DockerRegistryOperation &
      Readonly<{ reason: "registry_unreachable" | "controller_credentials" }>,
  ): Promise<T>;
}
