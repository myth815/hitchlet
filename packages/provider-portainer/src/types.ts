import type { PortainerFailure } from "@hitchlet/contracts/internal";
export type PortainerEvidence = Readonly<{
  engineId: string;
  dockerVersion: string;
  apiVersion: string;
  minimumApiVersion: string;
  os: string;
  architecture: string;
  portainerVersion: string;
  cpuCount: number;
  memoryBytes: number;
  containerCount: number;
  unmanagedContainerCount: number;
}>;
export type PortainerProbe = (input: {
  endpointUrl: string;
  environmentId: string;
  apiKey: string;
}) => Promise<PortainerEvidence>;
export type { PortainerFailure };
