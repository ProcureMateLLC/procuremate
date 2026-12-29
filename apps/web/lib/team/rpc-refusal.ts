import { ToolError } from '@/lib/chat/sanitize';

/**
 * The team RPCs refuse in words written for a person — `forbidden: admin access
 * required…`, `invalid: …`, "already a member of this organization",
 * `remove_member`'s bare "cannot remove yourself" — and only those may travel as
 * a ToolError's detail, because the chat receipt prints that verbatim; a
 * unique-index collision or a statement timeout stays a plain Error and
 * collapses to a category. The prefix is kept: the Settings page has always
 * shown the message as is (and matches on it in `humanTeamError`), and Argus
 * strips it for the receipt. Each caller names the non-`forbidden:` phrasings
 * its RPC uses for a user-caused refusal.
 */
export function rpcRefusal(message: string, invalidPrefixes: readonly string[]): Error {
  const lower = message.toLowerCase();
  if (lower.startsWith('forbidden:')) return new ToolError('permission denied', message);
  if (invalidPrefixes.some((prefix) => lower.startsWith(prefix))) {
    return new ToolError('invalid input', message);
  }
  return new Error(message);
}
