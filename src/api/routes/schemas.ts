import { z } from 'zod';

/** Shared request schemas. Every body/query/params goes through a zod schema before use. */
export const IdParams = z.strictObject({ id: z.uuid() });

export const Instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

export function limitQuery(max: number, fallback: number): z.ZodDefault<z.ZodCoercedNumber> {
  return z.coerce.number().int().min(1).max(max).default(fallback);
}

export const HttpUrl = z.url({ protocol: /^https?$/ });
