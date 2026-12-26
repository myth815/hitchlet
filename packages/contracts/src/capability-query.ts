import { Tag, type TagQuery } from "@differentiableai/foundation/tags";
import { z } from "zod";

/** JSON representation of the Foundation tag query used in Ticket requests. */
export type CapabilityQuery =
  | {
      readonly op: "tag";
      readonly tag: string;
      readonly match?: "exact" | "hierarchical" | undefined;
    }
  | {
      readonly op: "all" | "any" | "none";
      readonly queries: readonly CapabilityQuery[];
    };

export const CapabilityQuerySchema: z.ZodType<CapabilityQuery> = z.lazy(() =>
  z.union([
    z
      .object({
        op: z.literal("tag"),
        tag: z
          .string()
          .max(128)
          .refine((value) => {
            try {
              Tag.parse(value);
              return true;
            } catch {
              return false;
            }
          }, "Invalid capability tag"),
        match: z.enum(["exact", "hierarchical"]).optional(),
      })
      .strict(),
    z
      .object({
        op: z.enum(["all", "any", "none"]),
        queries: z.array(CapabilityQuerySchema),
      })
      .strict(),
  ]),
);

/** Adapts optional JSON fields to the Foundation value at the evaluation boundary. */
export function foundationCapabilityQuery(query: CapabilityQuery): TagQuery {
  return query.op === "tag"
    ? {
        op: "tag",
        tag: query.tag,
        ...(query.match ? { match: query.match } : {}),
      }
    : { op: query.op, queries: query.queries.map(foundationCapabilityQuery) };
}
