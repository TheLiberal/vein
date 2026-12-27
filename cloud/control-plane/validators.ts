import { z } from "zod";

export const uuidSchema = z.string().uuid();

export const orgScopedSchema = z
  .object({
    org: z.string().optional(),
  })
  .passthrough();

export const tenantScopedSchema = z
  .object({
    org: z.string().optional(),
    id: uuidSchema,
  })
  .passthrough();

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

export const plansSchema = z
  .object({
    org: z.string().optional(),
    soft: z.number().int().nonnegative().nullable().optional(),
    hard: z.number().int().nonnegative().nullable().optional(),
    autoTopup: z.boolean().optional(),
    free: z.boolean().optional(),
  })
  .passthrough();

export const subscribeSchema = z
  .object({
    org: z.string().optional(),
    operation: uuidSchema,
    tier: z.string().min(1),
    cells: z.number().int().positive(),
  })
  .passthrough();

export const alertSchema = z
  .object({
    org: z.string().optional(),
    id: uuidSchema,
    env: z.string().min(1),
    kind: z.enum(["run_failed", "dlq", "backup_stale", "spend_cap"]),
    channel: z.enum(["slack", "discord", "pagerduty", "webhook"]),
    target: z.string().optional(),
    threshold: z.number().positive().optional(),
    remove: z.boolean().optional(),
  })
  .passthrough();

export const replicaSchema = z
  .object({
    org: z.string().optional(),
    id: uuidSchema,
    remove: z.boolean().optional(),
    bucket: z.string().optional(),
    region: z.string().optional(),
    endpoint: z.string().optional(),
    accessKeyId: z.string().optional(),
    secretAccessKey: z.string().optional(),
  })
  .passthrough();

export const ingestSchema = z.object({
  org: z.string().optional(),
  id: uuidSchema,
  events: z.array(z.unknown()).min(1).max(64),
});

export const runActionSchema = z.object({
  org: z.string().optional(),
  id: uuidSchema,
  run: z.string().regex(/^[\w-]{1,128}$/),
});

export const syncSchema = z.object({
  org: z.string().optional(),
  id: uuidSchema,
  url: z.string().url().startsWith("https://").max(2048),
});
