// @vitest-environment node
//
// Live-API prompt-cache verification (NOT a CI test — gated on RUN_CACHE_VERIFY).
// Runs the real runChatTurn across two consecutive turns against the real
// Anthropic API, in two passes:
//   BEFORE — each request is rewritten to the old caching shape (system cached
//            at default 5m, no message-level breakpoints).
//   AFTER  — the markers as-is (system+cross-turn history at 1h, rolling 5m).
// Same control flow both passes; only the cache config differs. Proves:
//   1. within one turn's tool loop, later iterations READ the cached prefix
//   2. across consecutive turns, AFTER reads the cross-turn (1h) prefix incl.
//      history, while BEFORE re-bills the history as full-price input.
//
// Run: RUN_CACHE_VERIFY=true npx vitest run lib/chat/__tests__/cache-verify.test.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { runChatTurn, type AnthropicMessage } from '../loop';
import { buildChatSystemPrompt } from '../system-prompt';

const RUN = process.env.RUN_CACHE_VERIFY === 'true';

interface Usage {
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}
interface CallLog {
  turn: number;
  usage: Usage;
}

function loadKey(): void {
  if (process.env.ANTHROPIC_API_KEY) return;
  const txt = readFileSync(join(process.cwd(), '.env.local'), 'utf8');
  const m = /^ANTHROPIC_API_KEY\s*=\s*(.+)$/m.exec(txt);
  if (m) process.env.ANTHROPIC_API_KEY = m[1]!.trim().replace(/^['"]|['"]$/g, '');
}

// Rewrite a request to the OLD caching shape: system cached at default 5m (drop
// the ttl), and no cache_control anywhere in messages.
function toOldShape(req: { system?: unknown; messages?: unknown }): void {
  const sys = req.system;
  if (Array.isArray(sys)) {
    for (const b of sys as { cache_control?: unknown }[]) {
      if (b.cache_control) b.cache_control = { type: 'ephemeral' };
    }
  }
  const msgs = req.messages;
  if (Array.isArray(msgs)) {
    for (const m of msgs as { content?: unknown }[]) {
      if (Array.isArray(m.content)) {
        for (const b of m.content as { cache_control?: unknown }[]) delete b.cache_control;
      }
    }
  }
}

// A realistically chunky prior conversation (~10 turns of substantive text) so
// the cross-turn history cache is thousands of tokens — making the
// BEFORE-rebills-vs-AFTER-reads delta visible rather than lost in noise.
function seedHistory(): AnthropicMessage[] {
  const pairs: [string, string][] = [
    [
      'We run a 12-room outpatient clinic. Walk me through how reorder recommendations work and what data you use to generate them.',
      'Recommendations come from comparing each item’s current on-hand count against its par level and recent consumption rate. When projected days-of-cover drops below the lead time for that item’s preferred vendor, I surface a reorder rec with a suggested quantity that brings you back above par with a small safety buffer. I also fold in vendor minimums and pack sizes so the suggested quantity is actually orderable.',
    ],
    [
      'Last month we ran out of nitrile gloves twice. How do I stop that from happening again?',
      'Two levers. First, raise the par level on nitrile gloves so the safety buffer absorbs demand spikes — given two stockouts, I’d move it up about 30%. Second, shorten effective lead time by adding a backup vendor so a single supplier delay doesn’t starve you. I can stage both changes for your confirmation whenever you want.',
    ],
    [
      'What about masks and gowns — are those trending the same way?',
      'Masks are stable: consumption is flat and you’re holding about 18 days of cover. Gowns are creeping down — usage is up roughly 15% over the trailing three weeks, likely seasonal. They’re not critical yet, but at the current slope you’d cross the reorder threshold in about nine days, so expect a rec soon.',
    ],
    [
      'Our main distributor raised prices again. Is it worth shopping around?',
      'For commodity items like gloves, masks, and prep pads, yes — those are easy to second-source and the price spread across national distributors is meaningful. For anything requiring an account-specific contract or cold-chain handling, switching is more friction than it’s worth. I can run a savings pass that only flags items where a verified alternate vendor beats your current price by a real margin.',
    ],
    [
      'How do you decide the suggested order quantity exactly?',
      'I start from the gap between par and on-hand, add projected consumption across the vendor’s lead time, then round up to the nearest orderable pack size and respect the vendor’s order minimum. If an item is volatile I widen the safety buffer; if it’s cheap and shelf-stable I’ll round up more aggressively to cut the number of orders you place.',
    ],
  ];
  const out: AnthropicMessage[] = [];
  for (const [u, a] of pairs) {
    out.push({ role: 'user', content: u });
    out.push({ role: 'assistant', content: a });
  }
  return out;
}

interface Rig {
  calls: CallLog[];
  state: { turn: number };
  deps: Parameters<typeof runChatTurn>[0];
  systemPrompt: string;
  history?: AnthropicMessage[];
}

async function makeRig(mode: 'BEFORE' | 'AFTER', nonce: string): Promise<Rig> {
  const { getAnthropic } = await import('../../claude/client');
  const real = getAnthropic();
  const calls: CallLog[] = [];
  const state = { turn: 1 };

  const anthropic = {
    messages: {
      create: async (req: unknown) => {
        if (mode === 'BEFORE') toOldShape(req as { system?: unknown; messages?: unknown });
        const res = await real.messages.create(req as Parameters<typeof real.messages.create>[0]);
        const u = (res as { usage?: Partial<Usage> }).usage ?? {};
        calls.push({
          turn: state.turn,
          usage: {
            input_tokens: u.input_tokens ?? 0,
            cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
            cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
          },
        });
        return res;
      },
    },
  };

  const dispatchTool = (call: { name: string }) => {
    if (call.name === 'list-low-stock') {
      return Promise.resolve({
        kind: 'read' as const,
        data: {
          items: [
            { id: 'i1', name: 'Nitrile gloves (M)', count: 2, par: 10 },
            { id: 'i2', name: 'Surgical masks', count: 5, par: 20 },
            { id: 'i3', name: 'Alcohol prep pads', count: 1, par: 15 },
          ],
        },
        resultCount: 3,
      });
    }
    return Promise.resolve({ kind: 'error' as const, error: 'not available in verify harness' });
  };

  // Distinct org name per pass AND per run (nonce) so passes/runs never share
  // cache prefixes — each run starts cold, giving clean write-then-read numbers.
  const systemPrompt = buildChatSystemPrompt({
    orgName: `Test Clinic ${mode} ${nonce}`,
    vertical: 'medical_clinic',
    role: 'owner',
    capabilities: ['inventory:write', 'recs:write', 'vendors:write'],
  });

  const deps = {
    anthropic: anthropic as unknown as Parameters<typeof runChatTurn>[0]['anthropic'],
    meter: { orgId: 'org-test' },
    dispatchTool: dispatchTool as unknown as Parameters<typeof runChatTurn>[0]['dispatchTool'],
  };

  return { calls, state, deps, systemPrompt };
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function report(mode: string, calls: CallLog[]): void {
  // eslint-disable-next-line no-console
  console.log(`\n=== ${mode}: cache usage per create call ===`);
  calls.forEach((c, i) => {
    // eslint-disable-next-line no-console
    console.log(
      `  turn ${c.turn} call ${i}: input=${c.usage.input_tokens} ` +
        `write=${c.usage.cache_creation_input_tokens} read=${c.usage.cache_read_input_tokens}`,
    );
  });
  const total = calls.reduce(
    (a, c) => ({
      input: a.input + c.usage.input_tokens,
      read: a.read + c.usage.cache_read_input_tokens,
      write: a.write + c.usage.cache_creation_input_tokens,
    }),
    { input: 0, read: 0, write: 0 },
  );
  const denom = total.input + total.read + total.write || 1;
  // eslint-disable-next-line no-console
  console.log(
    `  TOTAL input=${total.input} read=${total.read} write=${total.write} ` +
      `read_ratio=${((total.read / denom) * 100).toFixed(1)}%`,
  );
}

describe.runIf(RUN)('prompt cache verification (live API)', () => {
  // Gap between turn 1 and turn 2. Default 330s (5.5 min) crosses the 5-minute
  // ephemeral TTL boundary: BEFORE's 5m system cache expires, AFTER's 1h cache
  // survives. Override with CACHE_GAP_SECONDS=0 to prove the read mechanic fast.
  const gapMs = Number(process.env.CACHE_GAP_SECONDS ?? 330) * 1000;
  const q1 = 'Check my current low-stock items and tell me how many there are.';
  const q2 = 'Of those, which one should I reorder first and why?';

  it('cross-turn 1h prefix survives the inter-turn gap; 5m would expire', async () => {
    loadKey();
    const nonce = `${Date.now()}`; // cold cache each run; test code only
    const before = await makeRig('BEFORE', nonce);
    const after = await makeRig('AFTER', nonce);
    const base = seedHistory();

    // --- Turn 1 (both passes): writes the cross-turn prefix into cache ---
    for (const rig of [before, after]) {
      rig.state.turn = 1;
      const r1 = await runChatTurn(rig.deps, {
        systemPrompt: rig.systemPrompt,
        userMessage: q1,
        history: base,
        maxIterations: 8,
      });
      rig.state.turn = 2;
      rig.history = [
        ...base,
        { role: 'user', content: q1 },
        { role: 'assistant', content: r1.finalText },
      ];
    }

    // --- Inter-turn gap: a user reading the reply before typing again ---
    // eslint-disable-next-line no-console
    console.log(`\n[waiting ${gapMs / 1000}s between turns — crosses the 5m TTL]`);
    await delay(gapMs);

    // --- Turn 2 (both passes) ---
    for (const rig of [before, after]) {
      await runChatTurn(rig.deps, {
        systemPrompt: rig.systemPrompt,
        userMessage: q2,
        history: rig.history!,
        maxIterations: 8,
      });
    }

    report('BEFORE', before.calls);
    report('AFTER', after.calls);

    const a1 = after.calls.filter((c) => c.turn === 1);
    const a2 = after.calls.filter((c) => c.turn === 2);
    const b2 = before.calls.filter((c) => c.turn === 2);

    // Turn 1 writes the cache; within-turn, a later iteration reads it.
    expect(a1[0]!.usage.cache_creation_input_tokens).toBeGreaterThan(0);
    if (a1.length >= 2) {
      expect(a1[a1.length - 1]!.usage.cache_read_input_tokens).toBeGreaterThan(0);
    }

    // Across consecutive turns: AFTER's first turn-2 call READS the prefix
    // that was cached in turn 1 — proving the 1h breakpoint survived the gap.
    expect(a2[0]!.usage.cache_read_input_tokens).toBeGreaterThan(0);

    if (gapMs > 300_000) {
      // The headline: across a >5m gap BEFORE's 5m cache has expired, so it
      // re-bills the whole prefix at full price (read≈0); AFTER reads it.
      expect(a2[0]!.usage.cache_read_input_tokens).toBeGreaterThan(
        b2[0]!.usage.cache_read_input_tokens * 2,
      );
      expect(a2[0]!.usage.input_tokens).toBeLessThan(b2[0]!.usage.input_tokens);
    }
  }, 600_000);
});
