#!/usr/bin/env node
/**
 * Bundle-size budget gate.
 *
 * CI already printed `next build`'s First Load JS and Middleware sizes to the
 * job summary, but nothing compared them to anything — a number on a page
 * nobody diffs. This turns that signal into a gate.
 *
 * Budgets are deliberately loose (~10% over measured): the job is to catch a
 * dependency accidentally pulled into the shared chunk — a date library, an
 * icon set, a stray `lib/claude` import reaching a client component — not to
 * argue about kilobytes. Tight budgets get raised reflexively until they mean
 * nothing.
 *
 * Exit codes: 0 = within budget, 1 = over budget, 2 = the gate itself failed.
 *
 * The 2 matters. The shell this replaces printed "(size line not found in this
 * build output)" and exited 0, so a `next build` whose output format changed
 * would silently retire the check while CI stayed green. That is the same
 * failure mode as an audit gate passing because npm audit could not run.
 */
import { readFileSync } from 'node:fs';

const LOG = process.argv[2] ?? '/tmp/next-build.log';

// Measured 2026-07-27 on main: shared 255 kB, middleware 158 kB.
// Raise deliberately, with the reason in the commit message — not to make a
// red build green.
const BUDGETS = [
  {
    name: 'First Load JS shared by all',
    pattern: /First Load JS shared by all\s+([\d.]+)\s*(kB|MB|B)/,
    budgetKb: 280,
    measuredKb: 255,
  },
  {
    name: 'Middleware',
    pattern: /Middleware\s+([\d.]+)\s*(kB|MB|B)/,
    budgetKb: 175,
    measuredKb: 158,
  },
];

function fail(msg) {
  console.error(`::error::${msg}`);
  process.exit(2);
}

let log;
try {
  log = readFileSync(LOG, 'utf8');
} catch (e) {
  fail(
    `cannot read build log at ${LOG}: ${e.message}. The build step must run first and tee its output there.`,
  );
}

// next build colourises its output; strip ANSI before matching or every
// pattern misses and the gate reports a format change that did not happen.
// eslint-disable-next-line no-control-regex
const clean = log.replace(/\x1b\[[0-9;]*m/g, '');

const toKb = (value, unit) => (unit === 'MB' ? value * 1024 : unit === 'B' ? value / 1024 : value);

const results = [];
for (const b of BUDGETS) {
  const m = clean.match(b.pattern);
  if (!m || m[1] === undefined || m[2] === undefined) {
    fail(
      `could not find "${b.name}" in ${LOG}. Either the build failed, or next build changed its ` +
        `output format — do not delete this check to go green, fix the pattern.`,
    );
  }
  const kb = toKb(Number(m[1]), m[2]);
  if (!Number.isFinite(kb)) fail(`parsed a non-numeric size for "${b.name}": ${m[1]} ${m[2]}`);
  results.push({ ...b, kb });
}

const over = results.filter((r) => r.kb > r.budgetKb);

console.log('### Bundle size\n');
console.log('| Asset | Size | Budget | Baseline |');
console.log('| --- | --- | --- | --- |');
for (const r of results) {
  const flag = r.kb > r.budgetKb ? ' ⚠️' : '';
  console.log(
    `| ${r.name} | ${r.kb.toFixed(1)} kB${flag} | ${r.budgetKb} kB | ${r.measuredKb} kB |`,
  );
}

if (over.length > 0) {
  console.error('');
  for (const r of over) {
    const delta = (r.kb - r.measuredKb).toFixed(1);
    console.error(
      `::error::${r.name} is ${r.kb.toFixed(1)} kB, over its ${r.budgetKb} kB budget ` +
        `(+${delta} kB vs the ${r.measuredKb} kB baseline). Check what entered the shared chunk: ` +
        `\`npm --workspace @procuremate/web run analyze\`.`,
    );
  }
  process.exit(1);
}

console.log(`\nWithin budget.`);
process.exit(0);
