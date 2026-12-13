import { z } from "zod";

const dockerContainerSchema = z
  .object({
    member: z.string().nullable(),
    image: z.string(),
    imageId: z.string().nullable(),
    hostname: z.string().nullable(),
    workingDirectory: z.string().nullable(),
    executable: z.string().nullable(),
    environmentNames: z.array(z.string()),
    user: z.string().nullable(),
    privileged: z.boolean().nullable(),
    readOnlyRoot: z.boolean().nullable(),
    addedCapabilities: z.array(z.string()),
    droppedCapabilities: z.array(z.string()),
    noNewPrivileges: z.boolean(),
    status: z.string(),
    health: z.string().nullable(),
    startedAt: z.iso.datetime().nullable(),
    restartCount: z.number().int().nonnegative().nullable(),
    restartPolicy: z.string().nullable(),
    logDriver: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    oomKilled: z.boolean().nullable(),
    cpuMillis: z.number().nonnegative().nullable(),
    memoryMiB: z.number().nonnegative().nullable(),
    pidsLimit: z.number().int().positive().nullable(),
    networks: z.array(
      z
        .object({
          name: z.string(),
          ipv4: z.string().nullable(),
          ipv6: z.string().nullable(),
        })
        .strict(),
    ),
    ports: z.array(
      z
        .object({
          containerPort: z.string(),
          hostAddress: z.string(),
          hostPort: z.string(),
        })
        .strict(),
    ),
    exposedPorts: z.array(z.string()),
    mounts: z.array(
      z
        .object({
          type: z.string(),
          target: z.string(),
          readOnly: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

/** Native facts scoped to the current allocation. No environment values or host mount sources. */
export const DockerInspectionSchema = z
  .object({
    checkedAt: z.iso.datetime(),
    containers: z.array(dockerContainerSchema).min(1),
  })
  .strict()
  .nullable();

export type DockerInspection = z.output<typeof DockerInspectionSchema>;
export type DockerContainerInspection = z.output<typeof dockerContainerSchema>;
