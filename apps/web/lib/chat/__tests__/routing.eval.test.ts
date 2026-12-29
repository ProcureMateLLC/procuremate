/**
 * Argus tool routing against the REAL model — a PAID, ON-DEMAND check, never CI.
 *
 * The scripted E2E harness and the unit tests prove what happens once the model
 * has picked a tool; nothing else proves it picks the right one for how people
 * actually phrase things. Each case below is one billable request to
 * FAST_MODEL with the real system prompt and the real tool list, asserting the
 * name of the first `tool_use` block. The file self-skips unless BOTH
 * ARGUS_ROUTING_EVAL=1 and ANTHROPIC_API_KEY are set — that skip is the only
 * guard. The key alone is not enough on purpose: a key exported in a shell
 * profile would otherwise bill twelve calls on every `npm run test` (and fail
 * the unit suite offline), and CI never sets either. Run it deliberately after
 * changing a tool description, the system prompt, or the model:
 *
 *   ARGUS_ROUTING_EVAL=1 ANTHROPIC_API_KEY=... npx vitest run lib/chat/__tests__/routing.eval.test.ts
 *
 * Cases run one at a time (vitest's order within a file), so a failure names
 * one phrasing rather than a rate limit.
 */
import { describe, it, expect } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { getAnthropic, FAST_MODEL } from '@/lib/claude/client';
import { buildChatSystemPrompt } from '@/lib/chat/system-prompt';
import { TOOLS, TOOLS_FOR_CLAUDE } from '@/lib/chat/tools';

const LIVE = process.env.ARGUS_ROUTING_EVAL === '1' && Boolean(process.env.ANTHROPIC_API_KEY);

/** Phrasing → every tool name an acceptable first call may have. */
const CASES: { prompt: string; expected: string[] }[] = [
  { prompt: 'invite sam@example.com as staff', expected: ['invite-teammate'] },
  // list-deliveries' description invites grounding a check-in against what is
  // awaiting receipt, so a read-first call is the documented path, not a miss.
  { prompt: '24 boxes of gloves just arrived', expected: ['check-in-delivery', 'list-deliveries'] },
  { prompt: 'what deliveries are waiting', expected: ['list-deliveries'] },
  { prompt: 'how many gloves do we have', expected: ['search-inventory'] },
  { prompt: "what's running low", expected: ['list-low-stock'] },
  // The model may ground the item before staging the move.
  { prompt: 'move 5 gloves to storage', expected: ['move-stock', 'search-inventory'] },
  { prompt: 'remember that snacks go in the pantry', expected: ['remember'] },
  // Likewise it may list the recs to find the id before snoozing.
  { prompt: 'snooze the bandages rec', expected: ['list-active-recs', 'snooze-rec'] },
  // Phase 1 (rooms, team, requests). Each write's description says to ground
  // the id with its read first, so the read is a documented path, not a miss.
  {
    prompt: 'add a room called Cold Storage to the main building',
    expected: ['add-room', 'list-buildings', 'list-rooms'],
  },
  { prompt: 'make sam@example.com a manager', expected: ['change-member-role', 'list-team'] },
  { prompt: 'approve the gloves request', expected: ['approve-request', 'list-open-requests'] },
  { prompt: 'rename the pantry to dry storage', expected: ['rename-room', 'list-rooms'] },
];

describe.skipIf(!LIVE)('Argus tool routing (live model)', () => {
  // A manager holds every capability (manager = owner), so the prompt lists
  // each one a tool declares — what getChatCapabilities returns for one.
  const capabilities = [...new Set(TOOLS.flatMap((t) => (t.capability ? [t.capability] : [])))];
  const system = buildChatSystemPrompt({
    orgName: 'Maple Park Nursing & Rehab',
    vertical: 'nursing_home',
    role: 'manager',
    capabilities,
  });
  // The generated schemas are plain objects; pin the discriminant the SDK's
  // Tool type wants rather than casting the whole request.
  const tools: Anthropic.Tool[] = TOOLS_FOR_CLAUDE.map((t) => ({
    ...t,
    input_schema: { ...t.input_schema, type: 'object' as const },
  }));

  for (const { prompt, expected } of CASES) {
    it(`"${prompt}" → ${expected.join(' or ')}`, async () => {
      const res = await getAnthropic().messages.create({
        model: FAST_MODEL,
        max_tokens: 200,
        system,
        messages: [{ role: 'user', content: prompt }],
        tools,
        metadata: { user_id: 'web:argus-routing-eval' },
      });
      const first = res.content.find(
        (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use',
      );
      expect(
        first,
        `no tool call — the model replied ${JSON.stringify(res.content)}`,
      ).toBeDefined();
      expect(expected).toContain(first?.name);
    }, 30_000);
  }
});
