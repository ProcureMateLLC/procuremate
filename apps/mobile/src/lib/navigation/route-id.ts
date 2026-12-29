import { z } from 'zod';

import type { ApiProblem } from '../api/envelope';

const routeUuidSchema = z.string().uuid();

export function parseRouteUuid(value: unknown): string | null {
  const parsed = routeUuidSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function encodeRouteUuid(value: unknown): string {
  const parsed = parseRouteUuid(value);
  if (parsed === null) {
    throw { kind: 'incompatible', status: 0, message: 'Invalid route ID' } satisfies ApiProblem;
  }
  return encodeURIComponent(parsed);
}
