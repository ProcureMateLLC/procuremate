/**
 * Exploratory QA agent (PM-357): a Claude tool-use loop that drives a
 * Playwright page like a brand-new user — navigates, clicks, fills, reads the
 * page — and reports anything broken as a structured finding. The hosting spec
 * (explore.spec.ts) provides an authenticated page in the seeded QA org; the
 * qa-explore workflow files the findings as deduped GitHub issues.
 *
 * Guardrails (mirroring the Linear issue):
 * - Budget: hard turn cap (QA_EXPLORE_MAX_TURNS, default 40) bounds spend;
 *   older screenshots are pruned from context so tokens stay flat per turn.
 * - Scope: same-origin navigation only; popups are closed immediately; the
 *   system prompt forbids sign-out, billing checkout, and destroying data the
 *   agent didn't create. Auth is already RLS-scoped to the QA org.
 * - Findings are data, not verdicts: the loop never fails the build — humans
 *   triage the filed issues.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { Page } from '@playwright/test';

interface Finding {
  title: string;
  severity: 'blocker' | 'major' | 'minor' | 'polish';
  steps: string;
  expected: string;
  actual: string;
  url: string;
}

export interface ExploreResult {
  findings: Finding[];
  summary: string;
  turns: number;
  consoleErrors: string[];
}

const MODEL = process.env.QA_EXPLORE_MODEL || 'claude-sonnet-4-6';
const MAX_TURNS = Number(process.env.QA_EXPLORE_MAX_TURNS || 40);
// Keep screenshots only for the most recent tool results; older ones become a
// text stub. Without this the context grows by a full image every turn.
const KEEP_IMAGES = 3;
const ARIA_SNAPSHOT_LIMIT = 4_000;

const SYSTEM_PROMPT = `You are an exploratory QA tester for ProcureMate, a camera-based inventory
platform for shelters, food banks, and similar facilities. You are signed in as
an ADMIN of a seeded QA org in a real browser. Act like a curious brand-new
user: click through the navigation (dashboard, inventory, locations, restock,
review, reports, settings...), open empty states, try obvious actions, and
judge every screen by "would a non-technical facility manager understand what
to do next?".

Report a finding (report_finding) when you hit: an error page or crash, a
console error tied to something visible, a dead end (problem shown with no next
action), broken/misleading copy, an element that doesn't respond, data that
contradicts itself across screens, or layout damage. Do NOT report: minor
styling taste, features you merely wish existed, or slow first loads.

Rules:
- Stay inside the app. Never sign out, never enter payment/checkout flows,
  never change org-level settings, and never delete data you did not create
  this session. If you create test data, name it starting with "QA Explore".
- Prefer breadth over depth: many screens shallowly beats one screen deeply.
- Before reporting, reproduce once to make sure it's real. Findings must have
  exact steps someone else can follow.
- After each action you receive the current URL, an accessibility snapshot,
  new console errors, and a screenshot. Trust the snapshot for structure and
  the screenshot for visual issues.
- You have a limited number of actions; when they run low, call finish with a
  summary of coverage and overall impressions.`;

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'goto',
    description: 'Navigate to an app path (must start with "/"). Same-origin only.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'click',
    description:
      'Click an element by ARIA role and accessible name (from the snapshot). Use nth when the name is ambiguous (0-based).',
    input_schema: {
      type: 'object',
      properties: {
        role: { type: 'string' },
        name: { type: 'string' },
        nth: { type: 'number' },
      },
      required: ['role', 'name'],
    },
  },
  {
    name: 'fill',
    description: 'Fill a textbox/searchbox/combobox identified by accessible name or label.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        value: { type: 'string' },
      },
      required: ['name', 'value'],
    },
  },
  {
    name: 'press',
    description: 'Press a keyboard key (e.g. "Enter", "Escape") on the focused element.',
    input_schema: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
  },
  {
    name: 'report_finding',
    description: 'Record a QA finding. Only for reproduced, concrete problems.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'One line, specific, no fluff' },
        severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'polish'] },
        steps: { type: 'string', description: 'Numbered reproduction steps' },
        expected: { type: 'string' },
        actual: { type: 'string' },
      },
      required: ['title', 'severity', 'steps', 'expected', 'actual'],
    },
  },
  {
    name: 'finish',
    description: 'End the session with a coverage summary.',
    input_schema: {
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    },
  },
];

type ToolInput = Record<string, unknown>;

function str(input: ToolInput, key: string): string {
  const v = input[key];
  return typeof v === 'string' ? v : '';
}

/** Serialize page state into tool_result content blocks (text + screenshot). */
async function observe(
  page: Page,
  newErrors: string[],
  note: string,
): Promise<Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam>> {
  // Snapshot can throw mid-navigation; a blank observation is better than
  // killing the whole exploration.
  let snapshot = '';
  try {
    snapshot = await page.locator('body').ariaSnapshot({ timeout: 10_000 });
  } catch {
    snapshot = '(aria snapshot unavailable — page may be mid-navigation)';
  }
  if (snapshot.length > ARIA_SNAPSHOT_LIMIT) {
    snapshot = `${snapshot.slice(0, ARIA_SNAPSHOT_LIMIT)}\n…(truncated)`;
  }
  let shot = '';
  try {
    shot = (await page.screenshot({ type: 'jpeg', quality: 50, timeout: 10_000 })).toString(
      'base64',
    );
  } catch {
    // Screenshot is best-effort; the text observation still lands.
  }
  const errText = newErrors.length
    ? `\nNEW CONSOLE ERRORS:\n${newErrors.slice(0, 10).join('\n')}`
    : '';
  const blocks: Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam> = [
    { type: 'text', text: `${note}\nURL: ${page.url()}${errText}\n\nPAGE:\n${snapshot}` },
  ];
  if (shot) {
    blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: shot },
    });
  }
  return blocks;
}

/** Drop image blocks from all but the last `KEEP_IMAGES` tool results. */
function pruneImages(messages: Anthropic.MessageParam[]): void {
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== 'user' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type !== 'tool_result' || !Array.isArray(block.content)) continue;
      if (block.content.some((b) => b.type === 'image')) {
        seen++;
        if (seen > KEEP_IMAGES) {
          block.content = block.content
            .filter((b) => b.type !== 'image')
            .concat([{ type: 'text', text: '(screenshot pruned to save context)' }]);
        }
      }
    }
  }
}

async function runTool(
  page: Page,
  name: string,
  input: ToolInput,
  findings: Finding[],
): Promise<{ note: string; done?: string }> {
  switch (name) {
    case 'goto': {
      const path = str(input, 'path');
      if (!path.startsWith('/')) return { note: `Refused: "${path}" is not an app path.` };
      await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      return { note: `Navigated to ${path}.` };
    }
    case 'click': {
      const role = str(input, 'role');
      const cname = str(input, 'name');
      const nth = typeof input.nth === 'number' ? input.nth : 0;
      const locator = page
        // Playwright's getByRole takes a closed union; the model's string is
        // validated by the locator lookup itself (unknown role → no match).
        .getByRole(role as Parameters<Page['getByRole']>[0], { name: cname })
        .nth(nth);
      try {
        await locator.click({ timeout: 10_000 });
        return { note: `Clicked ${role} "${cname}".` };
      } catch {
        return {
          note: `Could not click ${role} "${cname}" — not found/visible. Check the snapshot.`,
        };
      }
    }
    case 'fill': {
      const fname = str(input, 'name');
      const value = str(input, 'value');
      const byRole = page.getByRole('textbox', { name: fname }).first();
      const byLabel = page.getByLabel(fname).first();
      try {
        if (await byRole.isVisible({ timeout: 3_000 }).catch(() => false)) {
          await byRole.fill(value, { timeout: 10_000 });
        } else {
          await byLabel.fill(value, { timeout: 10_000 });
        }
        return { note: `Filled "${fname}".` };
      } catch {
        return { note: `Could not fill "${fname}" — no matching textbox/label.` };
      }
    }
    case 'press': {
      await page.keyboard.press(str(input, 'key'));
      return { note: `Pressed ${str(input, 'key')}.` };
    }
    case 'report_finding': {
      const severity = str(input, 'severity');
      findings.push({
        title: str(input, 'title'),
        severity: (['blocker', 'major', 'minor', 'polish'] as const).includes(
          severity as Finding['severity'],
        )
          ? (severity as Finding['severity'])
          : 'minor',
        steps: str(input, 'steps'),
        expected: str(input, 'expected'),
        actual: str(input, 'actual'),
        url: page.url(),
      });
      return { note: `Finding recorded (${findings.length} so far). Keep exploring.` };
    }
    case 'finish':
      return { note: 'Session finished.', done: str(input, 'summary') };
    default:
      return { note: `Unknown tool "${name}".` };
  }
}

export async function explore(page: Page): Promise<ExploreResult> {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const findings: Finding[] = [];
  const allErrors: string[] = [];
  let pendingErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text().slice(0, 300);
      allErrors.push(text);
      pendingErrors.push(text);
    }
  });
  page.on('pageerror', (err) => {
    const text = `pageerror: ${err.message.slice(0, 300)}`;
    allErrors.push(text);
    pendingErrors.push(text);
  });
  // Same-origin guardrail: anything that opens a new tab (vendor links etc.)
  // is closed immediately; exploration stays in the app tab.
  page.context().on('page', (extra) => {
    if (extra !== page) void extra.close().catch(() => {});
  });

  await page.goto('/dashboard', { waitUntil: 'domcontentloaded', timeout: 60_000 });
  const messages: Anthropic.MessageParam[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Begin exploring. Here is the app as you land on it:' },
        ...(await observe(page, [], 'Starting state.')),
      ],
    },
  ];

  let summary = '';
  let turn = 0;
  for (; turn < MAX_TURNS; turn++) {
    pruneImages(messages);
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 1_024,
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages,
    });
    messages.push({ role: 'assistant', content: response.content });

    const toolUses = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );
    if (toolUses.length === 0) {
      // Model replied with text only — nudge it back onto tools once, then stop.
      if (turn === MAX_TURNS - 1) break;
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: 'Use a tool to continue, or call finish.' }],
      });
      continue;
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    let finished = false;
    for (const use of toolUses) {
      const { note, done } = await runTool(
        page,
        use.name,
        (use.input ?? {}) as ToolInput,
        findings,
      );
      if (done !== undefined) {
        summary = done;
        finished = true;
        results.push({ type: 'tool_result', tool_use_id: use.id, content: note });
        continue;
      }
      // Give client-side navigation/rendering a beat before observing.
      await page.waitForTimeout(750);
      const errs = pendingErrors;
      pendingErrors = [];
      const remaining = MAX_TURNS - turn - 1;
      results.push({
        type: 'tool_result',
        tool_use_id: use.id,
        content: await observe(page, errs, `${note} (${remaining} actions left)`),
      });
    }
    messages.push({ role: 'user', content: results });
    if (finished) break;
  }

  if (!summary) summary = `Turn cap (${MAX_TURNS}) reached before finish was called.`;
  return { findings, summary, turns: turn + 1, consoleErrors: allErrors };
}
