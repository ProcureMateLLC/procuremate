/**
 * Helpers for PostgREST embedded relations. Supabase types a to-one embed as
 * `T | T[] | null` depending on how the FK is declared, so every loader that reads
 * `actor:users(name, email)`-style joins needs the same two normalisers.
 */
export type Embed<T> = T | T[] | null;

export interface UserEmbed {
  name: string | null;
  email: string | null;
}

/** First (or only) embedded row, or null. */
export function one<T>(e: Embed<T>): T | null {
  return (Array.isArray(e) ? e[0] : e) ?? null;
}

/** Display name for an embedded user: name, else email, else null. */
export function actorName(e: Embed<UserEmbed>): string | null {
  const u = one(e);
  return u?.name ?? u?.email ?? null;
}
