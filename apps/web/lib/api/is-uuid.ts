import { z } from 'zod';

// Guard for uuid [id] route segments. A non-uuid (e.g. a stray
// `/api/inventory/attribution` from an empty-id fetch) would otherwise reach
// Postgres as `id = 'attribution'` and 500 with "invalid input syntax for type
// uuid" (PM-280). Callers answer 404 instead.
export const isUuid = (v: string): boolean => z.string().uuid().safeParse(v).success;
