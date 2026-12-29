// Argus persistent memory (PM-168): the user's durable standing notes, loaded
// into the chat system prompt and managed through the remember / forget /
// list-memories tools. Strictly per-user; soft-deleted on forget.
//
// The client is the plain (schema-untyped) SupabaseClient because chat_memories
// lands in the generated Database types only after the migration is applied to
// prod and db:types is re-run — same posture as confirmFileIntake. RLS pins
// every row to (org, own user); the explicit filters here are belt-and-braces.
import type { SupabaseClient } from '@supabase/supabase-js';
import { ToolError } from './sanitize';

export interface ChatMemory {
  id: string;
  content: string;
  createdAt: string;
}

/** Hard per-user cap — the prompt block must stay small and curated. */
export const MEMORY_CAP = 50;
export const MEMORY_MAX_LENGTH = 500;
// Shared with the remember builder, which pre-checks both so the model can
// relay the reason before the user taps a Confirm that would only fail. Read
// by the model AND shown verbatim on a failed receipt, which appends its own
// period — so plain wording, no trailing period.
export const MEMORY_LENGTH_MESSAGE = `A memory must be 1–${MEMORY_MAX_LENGTH} characters`;
export const MEMORY_FULL_MESSAGE = `Memory is full (${MEMORY_CAP} notes) — forget one before saving another`;

/** Live memories, oldest first (stable order keeps the cached prompt prefix byte-stable). */
export async function listChatMemories(
  sb: SupabaseClient,
  organizationId: string,
  userId: string,
): Promise<ChatMemory[]> {
  const { data, error } = await sb
    .from('chat_memories')
    .select('id, content, created_at')
    .eq('organization_id', organizationId)
    .eq('user_id', userId)
    .is('deleted_at', null)
    .order('created_at', { ascending: true })
    .limit(MEMORY_CAP);
  if (error) throw new Error(error.message);
  return ((data ?? []) as { id: string; content: string; created_at: string }[]).map((r) => ({
    id: r.id,
    content: r.content,
    createdAt: r.created_at,
  }));
}

/** Save a note. Refuses past the cap — the user curates, we never silently evict. */
export async function insertChatMemory(
  sb: SupabaseClient,
  organizationId: string,
  userId: string,
  content: string,
): Promise<ChatMemory> {
  const trimmed = content.trim();
  if (trimmed.length === 0 || trimmed.length > MEMORY_MAX_LENGTH) {
    throw new ToolError('invalid input', MEMORY_LENGTH_MESSAGE);
  }
  const existing = await listChatMemories(sb, organizationId, userId);
  if (existing.length >= MEMORY_CAP) {
    throw new ToolError('invalid input', MEMORY_FULL_MESSAGE);
  }
  const { data, error } = await sb
    .from('chat_memories')
    .insert({ organization_id: organizationId, user_id: userId, content: trimmed })
    .select('id, content, created_at')
    .single();
  if (error) throw new Error(error.message);
  const row: { id: string; content: string; created_at: string } = data;
  return { id: row.id, content: row.content, createdAt: row.created_at };
}

/** Soft-delete one of the caller's own notes. Throws if it isn't theirs (or is already gone). */
export async function forgetChatMemory(
  sb: SupabaseClient,
  organizationId: string,
  userId: string,
  memoryId: string,
): Promise<void> {
  const { data, error } = await sb
    .from('chat_memories')
    .update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', memoryId)
    .eq('organization_id', organizationId)
    .eq('user_id', userId)
    .is('deleted_at', null)
    .select('id');
  if (error) throw new Error(error.message);
  if (((data ?? []) as { id: string }[]).length === 0) {
    throw new ToolError('not found', 'That note does not exist (it may already be forgotten)');
  }
}
