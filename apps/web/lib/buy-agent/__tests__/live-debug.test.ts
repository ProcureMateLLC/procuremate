// @vitest-environment node
/**
 * Live-debug harness — runs the REAL research pipeline (Tavily + Claude +
 * Supabase) for a couple of inventory items and prints every step. Opt-in
 * only (skipped unless LIVE_DEBUG=1) so CI and normal `npm test` stay
 * hermetic. Costs a few cents per run:
 *
 *   LIVE_DEBUG=1 npx vitest run lib/buy-agent/__tests__/live-debug.test.ts
 */
import { describe, it, vi } from 'vitest';
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import type * as TavilyModule from '../tavily';
import type * as ClaudeClientModule from '@/lib/claude/client';

const LIVE = process.env.LIVE_DEBUG === '1' && fs.existsSync('.env.local');

if (LIVE) {
  for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) process.env[m[1]!] ??= m[2]!.replace(/^"|"$/g, '');
  }
}

const out = (s: string) => process.stdout.write(s + '\n');

vi.mock('../tavily', async (importOriginal) => {
  const actual = await importOriginal<typeof TavilyModule>();
  return {
    ...actual,
    tavilySearch: async (q: string) => {
      out(`\n── TAVILY SEARCH: ${q}`);
      const r = await actual.tavilySearch(q);
      for (const x of r) {
        out(`   • ${x.url}  (fullyExtracted=${!!x.fullyExtracted}, ${x.content.length} chars)`);
      }
      return r;
    },
    tavilyFindProductPage: async (n: string, v: string) => {
      out(`\n── FALLBACK PAGE SEARCH: "${n}" @ ${v}`);
      const r = await actual.tavilyFindProductPage(n, v);
      out(`   → ${r ? `${r.url} (fullyExtracted=${!!r.fullyExtracted})` : 'none found'}`);
      return r;
    },
  };
});

vi.mock('@/lib/claude/client', async (importOriginal) => {
  const actual = await importOriginal<typeof ClaudeClientModule>();
  return {
    ...actual,
    getAnthropic: () => {
      const client = actual.getAnthropic();
      return {
        messages: {
          create: async (args: Record<string, unknown>) => {
            const res = (await client.messages.create(args as never)) as {
              content: { type: string; text?: string }[];
            };
            const text = res.content
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join('');
            const uid = (args.metadata as { user_id?: string } | undefined)?.user_id;
            out(`\n── CLAUDE [${uid}]:\n${text}`);
            return res;
          },
        },
      };
    },
  };
});

describe.runIf(LIVE)('live pipeline debug', () => {
  it('runs the real research flow for recent items and prints each step', async () => {
    const sb = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );
    const { selectEligibleItems } = await import('../engine');
    const { researchOfferWithClaude } = await import('../research');
    const { buildSavingsRec } = await import('../compute');

    const { data: recent, error } = await sb
      .from('inventory_items')
      .select('id, display_name, organization_id, created_at')
      .is('removed_at', null)
      .order('created_at', { ascending: false })
      .limit(10);
    if (error) {
      out(`DB error: ${error.message}`);
      return;
    }
    const orgId = recent?.[0]?.organization_id as string | undefined;
    if (!orgId) {
      out('No inventory items found.');
      return;
    }
    const orgItems = (recent ?? []).filter((r) => r.organization_id === orgId);
    out(
      `ITEMS (org ${orgId}):\n` +
        orgItems.map((i) => `  ${i.id}  ${i.display_name as string}`).join('\n'),
    );

    // Control: a well-specified item (brand + size) — proves the pipeline finds,
    // verifies, and ranks offers when the item has enough identity to match on.
    const syntheticItem = {
      id: 'synthetic',
      canonicalItemId: null,
      displayName: 'Dawn Professional Dish Soap 1 Gallon',
      category: 'cleaning',
      identifiers: [],
      currentUnitPrice: 22.0,
      quantityOnHand: 5,
    };
    out(`\n════ CONTROL ITEM: ${syntheticItem.displayName} | baseline=$22`);
    const controlOffer = await researchOfferWithClaude(syntheticItem, { orgId: 'org-test' });
    out(`\nFINAL OFFER: ${JSON.stringify(controlOffer, null, 2)}`);
    const controlBuilt = buildSavingsRec(syntheticItem, controlOffer);
    out(
      `ENGINE DECISION: ${controlBuilt.skip ? `SKIP — ${controlBuilt.reason}` : `REC — ${controlBuilt.args.p_why}`}`,
    );

    for (const target of orgItems.slice(0, 2)) {
      const [item] = await selectEligibleItems(sb as never, orgId, {
        onlyItemId: target.id as string,
      });
      if (!item) {
        out(`\n════ ${target.display_name as string}: not eligible?!`);
        continue;
      }
      out(
        `\n════ ITEM: ${item.displayName} | baseline=$${item.currentUnitPrice} | identifiers=${JSON.stringify(item.identifiers)}`,
      );
      const offer = await researchOfferWithClaude(item, { orgId: 'org-test' });
      out(`\nFINAL OFFER: ${JSON.stringify(offer, null, 2)}`);
      const built = buildSavingsRec(item, offer);
      out(
        `ENGINE DECISION: ${built.skip ? `SKIP — ${built.reason}` : `REC — ${built.args.p_why}`}`,
      );
    }
  }, 300_000);
});
