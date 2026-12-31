import { z } from "zod";

/** Deployment-defined business name. The network adapter owns the route identity. */
export const networkExitSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u);

/** An explicit exit is delivered by one isolated Docker project endpoint. */
export const designatedExitPolicySchema = z.object({
  exit: networkExitSchema,
  dockerMode: z.literal("filtered"),
  tartMode: z.undefined().optional(),
  ipv6: z.literal("disabled"),
  allowedEgress: z.tuple([]),
  allowedIngressSourceCidrs: z.tuple([]),
});

/** The provider and admission must agree on what an endpoint can carry. */
export function supportsDockerEndpoint(input: {
  isolated: boolean;
  group: boolean;
  designatedExit: boolean;
  accessProtocol: string | undefined;
  startupTools: boolean;
  ipv6: unknown;
  allowedEgress: unknown;
}): boolean {
  return (
    input.accessProtocol === "none" &&
    !input.startupTools &&
    (!input.group || (input.isolated && !input.designatedExit)) &&
    (!input.designatedExit || input.isolated) &&
    (!input.isolated ||
      (input.ipv6 === "disabled" &&
        Array.isArray(input.allowedEgress) &&
        input.allowedEgress.length === 0))
  );
}

const ipv4 = z.ipv4();
/** Omitted scope preserves the existing forwarded-egress contract. */
export const networkDestinationSchema = z
  .object({
    cidr: z.string().min(3).max(64),
    protocol: z.enum(["tcp", "udp"]),
    ports: z.array(z.number().int().min(1).max(65535)).min(1),
    destinationScope: z.enum(["forward", "host"]).optional(),
  })
  .strict()
  .superRefine((rule, context) => {
    if (rule.destinationScope !== "host") return;
    if (
      !rule.cidr.endsWith("/32") ||
      !ipv4.safeParse(rule.cidr.slice(0, -3)).success ||
      rule.cidr === "0.0.0.0/32"
    )
      context.addIssue({
        code: "custom",
        path: ["cidr"],
        message: "Host egress requires one explicit IPv4 /32 destination",
      });
    if (rule.protocol !== "tcp")
      context.addIssue({
        code: "custom",
        path: ["protocol"],
        message: "Host egress requires TCP with explicit ports",
      });
  });

export type NetworkDestination = Readonly<
  Omit<z.infer<typeof networkDestinationSchema>, "ports"> & {
    ports: readonly number[];
  }
>;

/** One existing site route and its DNS suffix. The consumer selects the authorized Profile only. */
export const privateRouteTargetSchema = z
  .object({
    // xt_string accepts a 128 byte pattern. A full DNS name adds two bytes.
    domain: z
      .hostname()
      .max(125)
      .refine((name) => {
        const d = name.toLowerCase();
        return (
          d === name &&
          d.includes(".") &&
          !d.endsWith(".") &&
          !ipv4.safeParse(d).success &&
          !["projects.internal", "netbird.selfhosted"].some(
            (reserved) => d === reserved || d.endsWith("." + reserved),
          )
        );
      }),
    destination: networkDestinationSchema.refine((rule) => {
      const ip = rule.cidr.slice(0, -3);
      return (
        rule.destinationScope !== "host" &&
        rule.cidr.endsWith("/32") &&
        ipv4.safeParse(ip).success &&
        /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/u.test(ip)
      );
    }),
  })
  .strict();

export type PrivateRouteTarget = Readonly<{
  domain: string;
  destination: NetworkDestination;
}>;
