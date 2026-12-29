// Memory tools (PM-168): remember / forget proposal builders + confirm
// dispatchers, and the list-memories read. Same build/confirm split as
// writes.ts — builders never mutate; confirms run after the card's Confirm.
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ToolWriteResult, WriteProposal } from '../types';
import { ToolError } from '../sanitize';
import {
  insertChatMemory,
  forgetChatMemory,
  listChatMemories,
  MEMORY_CAP,
  MEMORY_MAX_LENGTH,
  MEMORY_FULL_MESSAGE,
  MEMORY_LENGTH_MESSAGE,
  type ChatMemory,
} from '../memories';

export async function buildRememberProposal(
  sb: SupabaseClient,
  orgId: string,
  userId: string,
  args: { content: string },
): Promise<ToolWriteResult> {
  const content = args.content.trim();
  if (content.length === 0 || content.length > MEMORY_MAX_LENGTH) {
    throw new ToolError('invalid input', MEMORY_LENGTH_MESSAGE);
  }
  // Cap check at build time so the model can relay "memory is full" before the
  // user taps a Confirm that would only fail. Re-checked at confirm.
  const existing = await listChatMemories(sb, orgId, userId);
  if (existing.length >= MEMORY_CAP) {
    throw new ToolError('invalid input', MEMORY_FULL_MESSAGE);
  }
  return { kind: 'write', proposal: { tool: 'remember', content } };
}

export async function buildForgetProposal(
  sb: SupabaseClient,
  orgId: string,
  userId: string,
  args: { memoryId: string },
): Promise<ToolWriteResult> {
  const memories = await listChatMemories(sb, orgId, userId);
  const match = memories.find((m) => m.id === args.memoryId);
  if (!match) {
    throw new ToolError(
      'not found',
      'No note with that id — call list-memories and use an id from the result.',
    );
  }
  return {
    kind: 'write',
    proposal: { tool: 'forget', memoryId: match.id, content: match.content },
  };
}

export async function listMemoriesTool(
  sb: SupabaseClient,
  orgId: string,
  userId: string,
): Promise<{ items: ChatMemory[] }> {
  return { items: await listChatMemories(sb, orgId, userId) };
}

export async function confirmRemember(
  sb: SupabaseClient,
  orgId: string,
  userId: string,
  proposal: Extract<WriteProposal, { tool: 'remember' }>,
): Promise<void> {
  await insertChatMemory(sb, orgId, userId, proposal.content);
}

export async function confirmForget(
  sb: SupabaseClient,
  orgId: string,
  userId: string,
  proposal: Extract<WriteProposal, { tool: 'forget' }>,
): Promise<void> {
  await forgetChatMemory(sb, orgId, userId, proposal.memoryId);
}
