import { z } from "zod";

export const uuidSchema = z.string().uuid();

export const provisionSchema = z.object({
  org: z.string().optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[a-zA-Z0-9_ -]+$/),
  region: z.string().optional(),
  operation: uuidSchema,
});

export const checkoutSchema = z.object({
  org: z.string().optional(),
  cents: z.union([z.literal(2900), z.literal(5800), z.literal(14500)]),
  operation: uuidSchema,
});

export const issueKeySchema = z.object({
  org: z.string().optional(),
  id: uuidSchema,
});

export const revokeKeySchema = z.object({
  org: z.string().optional(),
  id: uuidSchema,
  keyId: uuidSchema,
});

export function parseJsonBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new Response(
      JSON.stringify({
        error: "Invalid request payload",
        issues: result.error.issues,
      }),
      {
        status: 400,
        headers: { "content-type": "application/json" },
      },
    );
  }
  return result.data;
}
