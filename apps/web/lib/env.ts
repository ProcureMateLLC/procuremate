/**
 * Server-side env-var contract. Imported at server boot (instrumentation.ts)
 * so missing/invalid config fails loudly in production instead of producing
 * cryptic `undefined` errors deep in a request.
 *
 * In development we only warn — local devs without Resend/etc. should
 * still be able to run the app.
 */
import { z } from 'zod';
import { isValidDottedVersion } from '@/lib/camera/availability';
import { CAMERA_LABEL_TEXT_RETENTION_DEFAULT_DAYS } from '@/lib/camera/label-text-retention';
import { isValidStripePriceId, normalizeStripePriceId } from '@/lib/stripe/price-id';

/**
 * A Stripe Price id, tolerant of the two ways one gets mangled on the way into a
 * dashboard env field: wrapping quotes/whitespace, and a pasted `NAME=value`
 * line. Both are normalised away, then the result must actually look like a
 * Price id — so `No such price` fails at boot with a readable message instead of
 * mid-checkout with a 500 (PM-426).
 */
function stripePriceId(name: string) {
  return z
    .string()
    .transform((value) => normalizeStripePriceId(name, value))
    .refine(isValidStripePriceId, {
      message: 'must be a Stripe Price id (price_…)',
    });
}

const baseSchema = z.object({
  // --- Required everywhere ---
  NEXT_PUBLIC_SUPABASE_URL: z.string().url(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(20),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  NEXT_PUBLIC_APP_URL: z
    .string()
    .default(process.env.NODE_ENV === 'production' ? '' : 'http://localhost:3000')
    .refine(
      (v) => process.env.NODE_ENV !== 'production' || (v.length > 0 && !v.includes('localhost')),
      { message: 'NEXT_PUBLIC_APP_URL must be a public URL in production' },
    )
    .refine((v) => v === '' || /^https?:\/\/[^\s]+$/i.test(v), {
      message: 'NEXT_PUBLIC_APP_URL must be a valid URL',
    }),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  // Enable only after the additive migration and deletion fulfilment runbook
  // have been reviewed. This flag enables requests, never automatic deletion.
  ACCOUNT_DELETION_REQUESTS_ENABLED: z.enum(['true', 'false']).default('false'),
  // Dedicated server-only AES-256 key ring. No fallback to JWT/provider secrets.
  // Keep old key IDs while re-encrypting stored grants during an approved rotation.
  SOURCE_CREDENTIAL_KEYS: z.string().min(1).optional(),
  SOURCE_CREDENTIAL_ACTIVE_KEY_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  // Separate restricted-scope Google project, never the Google login grant.
  // Enable only for an approved deployment/test audience after provider review.
  GMAIL_MAILBOX_ENABLED: z.enum(['true', 'false']).default('false'),
  GMAIL_MAILBOX_ISOLATED_PROJECT: z.enum(['true', 'false']).default('false'),
  GMAIL_MAILBOX_CLIENT_ID: z.string().min(1).optional(),
  GMAIL_MAILBOX_CLIENT_SECRET: z.string().min(1).optional(),
  GMAIL_CAPTURE_ENABLED: z.enum(['true', 'false']).default('false'),
  POS_STOCK_ACTIVATION_ENABLED: z.enum(['true', 'false']).default('false'),
  // Confidential Clover v2 application. Separate from ordering/Zinc and off by default.
  CLOVER_SOURCE_ENABLED: z.enum(['true', 'false']).default('false'),
  CLOVER_CAPTURE_ENABLED: z.enum(['true', 'false']).default('false'),
  CLOVER_ENVIRONMENT: z.enum(['sandbox', 'north_america', 'europe', 'latin_america']).optional(),
  CLOVER_CLIENT_ID: z.string().min(1).optional(),
  CLOVER_CLIENT_SECRET: z.string().min(1).optional(),
  SQUARE_SOURCE_ENABLED: z.enum(['true', 'false']).default('false'),
  SQUARE_CAPTURE_ENABLED: z.enum(['true', 'false']).default('false'),
  SQUARE_ENVIRONMENT: z.enum(['sandbox', 'production']).optional(),
  SQUARE_CLIENT_ID: z.string().min(1).optional(),
  SQUARE_CLIENT_SECRET: z.string().min(1).optional(),
  SQUARE_WEBHOOK_URL: z.url().optional(),
  SQUARE_WEBHOOK_SIGNATURE_KEY: z.string().min(1).optional(),

  // --- AI (Claude) — manual shelf photos, invoice OCR and text features ---
  ANTHROPIC_API_KEY: z.string().min(10).optional(),
  ANTHROPIC_PRIMARY_MODEL: z.string().default('claude-sonnet-4-6'),
  ANTHROPIC_ESCALATION_MODEL: z.string().default('claude-opus-4-8'),
  // Manual-photo and invoice vision model, separate from text calls. Unset
  // falls back to PRIMARY; model accuracy requires measured sample results.
  ANTHROPIC_VISION_MODEL: z.string().optional(),
  // Fast/cheap tier for high-volume text tasks (price research, classification).
  // Read in lib/claude/client.ts; declared here so it's validated + documented.
  ANTHROPIC_FAST_MODEL: z.string().default('claude-haiku-4-5-20251001'),
  // Optional OpenAI fallback for Argus chat: when OPENAI_API_KEY is set, a chat
  // turn that fails on Anthropic (bad/expired key, rate-limit, outage) is
  // transparently retried on OpenAI. See lib/chat/provider-fallback.ts +
  // lib/chat/openai-stream.ts. Unset ⇒ no fallback (no behavior change).
  OPENAI_API_KEY: z.string().min(10).optional(),
  // One OpenAI model per org-selectable tier (lib/ai-credit/tiers.ts), so the
  // fallback honors the org's choice instead of always landing on one model.
  // Every default must exist in MODEL_PRICES — an unpriced model would meter
  // tokens at NULL cost, i.e. AI that never draws down the org's credit.
  OPENAI_MODEL: z.string().default('gpt-4o'),
  OPENAI_FAST_MODEL: z.string().default('gpt-4o-mini'),
  OPENAI_CAPABLE_MODEL: z.string().default('gpt-5.6-sol'),
  // Operational off-switch for the per-message chat escalation router
  // (app/api/chat/turn). 'false' pins every turn to the tier's primary model — a
  // spend lever that needs no code change. Unset ⇒ escalation enabled.
  CHAT_MODEL_ESCALATION: z.enum(['true', 'false']).optional(),
  // Exact invoice reconciliation has no relative-error tolerance. Bound the
  // number of paid rereads before returning the draft for human review.
  INVOICE_MAX_REREADS: z.coerce.number().int().min(0).max(3).default(1),
  // Opt-in: log Mate chat prompt-cache usage (creation/read tokens) per call so
  // cache hits can be verified live. Off by default to avoid per-turn log noise.
  LOG_CACHE_USAGE: z.enum(['true', 'false']).default('false'),

  // --- Camera recognition: bundled palms → Gemini → inventory review ---
  // Both camera endpoints return 503 until the key exists and both prices are
  // above zero. A zero price counts as not configured.
  // There is no local product-model fallback or mode switch.
  CAMERA_RECOGNITION_MODEL: z.string().min(1).default('gemini-3.8-flash'),
  GEMINI_API_KEY: z.string().min(10).optional(),
  // Google's list price for CAMERA_RECOGNITION_MODEL, in micro-dollars per
  // million tokens. Both must be above zero before a camera clip can be read, so
  // every call can draw down the organization's AI credit.
  GEMINI_PRICE_INPUT_MICROS_PER_MTOK: z.coerce.number().int().min(0).optional(),
  GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: z.coerce.number().int().min(0).optional(),

  // --- Web search (Tavily) — buy agent price research ---
  TAVILY_API_KEY: z.string().min(10).optional(),
  // Items researched in parallel per buy-agent sweep (engine.ts). Tavily calls
  // within one item stay sequential, so peak in-flight Tavily ≈ this value.
  BUY_RESEARCH_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),

  // --- Verdict layer & price intelligence (spec 04) ---
  // GOOD if landed cost is >= this fraction below the 90-day baseline; BAD if
  // >= this fraction above; FAIR in between. Org settings can override per-org.
  VERDICT_GOOD_THRESHOLD: z.coerce.number().min(0).max(1).default(0.08),
  VERDICT_BAD_THRESHOLD: z.coerce.number().min(0).max(1).default(0.08),
  // Minimum price-history points before a real baseline is trusted; below this
  // the calculator falls back to the latest invoice ground-truth price.
  VERDICT_MIN_SAMPLES: z.coerce.number().int().positive().default(3),
  // Extra days added to vendor lead time when deciding BUY_NOW vs WAIT.
  VERDICT_SAFETY_BUFFER_DAYS: z.coerce.number().int().min(0).default(2),
  // Opportunistic buy module (spec 04 §5) — ON by default (2026-06-09:
  // don't wait on the Q11 sign-off). Set to 'false' to disable: no opportunistic
  // scan runs and verdict rule 6 never fires.
  OPPORTUNISTIC_BUY_ENABLED: z.enum(['true', 'false']).default('true'),
  // Hard per-run cap on items a single opportunistic sweep may price-research.
  OPPORTUNISTIC_MAX_ITEMS_PER_RUN: z.coerce.number().int().positive().default(25),
  // Minimum hours between opportunistic sweeps for an org.
  OPPORTUNISTIC_MIN_INTERVAL_HOURS: z.coerce.number().int().positive().default(24),
  // Price-discovery sweep (PM-248) — the scheduled counterpart to opportunistic.
  // Where opportunistic REFRESHES already-priced, well-stocked items, discovery
  // DISCOVERS prices for never-priced items (uncovered-first via selectCoverage)
  // so below-par items stop showing "no price yet" without a manual trigger.
  // ON by default; set 'false' to disable (the cron then no-ops).
  PRICE_DISCOVERY_ENABLED: z.enum(['true', 'false']).default('true'),
  // Minimum hours between discovery sweeps for an org.
  PRICE_DISCOVERY_MIN_INTERVAL_HOURS: z.coerce.number().int().positive().default(24),

  // --- Storage ---
  SUPABASE_STORAGE_BUCKET: z.string().default('snapshots'),
  // Camera-frame snapshots (snapshots bucket) are kept this many days; the
  // prune-archived-images cron enforces it.
  SNAPSHOT_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  // User-submitted shelf-scan stills (org-uploads bucket): the same public
  // 30-day default as camera snapshots, enforced by the same prune cron.
  IMAGE_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  // Reviewed label transcripts only; waiting review evidence is never cleared.
  // The privacy page states the default, so a different production value means
  // changing that page too.
  CAMERA_LABEL_TEXT_RETENTION_DAYS: z.coerce
    .number()
    .int()
    .min(7)
    .max(3650)
    .default(CAMERA_LABEL_TEXT_RETENTION_DEFAULT_DAYS),

  // --- Service-to-service ---
  CRON_SECRET: z.string().min(16).optional(),
  // HMAC signing key for short-lived mobile → browser handoff assertions.
  // Falls back to CRON_SECRET so existing production deployments remain
  // operable; a dedicated value allows independent rotation.
  MOBILE_WEB_HANDOFF_SECRET: z.string().min(16).optional(),
  // HMAC signing key for room-QR guest grants. Required in production; a missing
  // value is tolerated in dev (the grant module falls back to a dev-only key).
  ROOM_QR_GRANT_SECRET: z
    .string()
    .min(16)
    .optional()
    .refine((v) => process.env.NODE_ENV !== 'production' || (v?.length ?? 0) >= 16, {
      message: 'ROOM_QR_GRANT_SECRET must be set (>=16 chars) in production',
    }),

  // --- Email ---
  RESEND_API_KEY: z.string().min(10).optional(),
  RESEND_FROM_EMAIL: z.string().optional(),
  RESEND_REPLY_TO_EMAIL: z.string().optional(),
  // Physical mailing address for the CAN-SPAM footer on notification emails.
  // Set this before sending marketing/recurring email at scale.
  COMPANY_POSTAL_ADDRESS: z.string().optional(),
  // HMAC signing key for RFC 8058 one-click email-unsubscribe tokens
  // (lib/email/unsubscribe-token.ts). When unset the token module falls back to
  // CRON_SECRET (same inbound-secret trust level) so one-click still works out of
  // the box; a dedicated key here just lets it rotate independently. Follows the
  // CRON_SECRET / ROOM_QR_GRANT_SECRET inbound-secret pattern.
  UNSUBSCRIBE_TOKEN_SECRET: z.string().min(16).optional(),
  // Resend inbound webhook signing secret (Svix format — a `whsec_…` value).
  // Verifies bounce/complaint deliveries at /api/webhooks/resend; that route
  // 401s ("not configured") when unset, so unsigned inbound is never processed.
  // Inbound-auth secret — stays STRICT (not in LENIENT_FEATURE_KEYS, like
  // CRON_SECRET): a set-but-implausible value must fail, not be coerced to unset.
  RESEND_WEBHOOK_SECRET: z.string().min(10).optional(),

  // --- Push notifications (APNs / iOS) ---
  // All optional: dispatch is a no-op unless the full Apple cred set is present
  // (see lib/push/dispatch.ts).
  APNS_KEY_ID: z.string().optional(),
  APNS_TEAM_ID: z.string().optional(),
  APNS_KEY_P8: z.string().optional(), // contents of AuthKey_XXX.p8
  APNS_BUNDLE_ID: z.string().optional(), // e.g. com.procuremate.app
  APNS_HOST: z.string().url().default('https://api.push.apple.com'),

  // Android App Links verification (/.well-known/assetlinks.json): the
  // SHA-256 cert fingerprints of the app's signers, comma-separated
  // (colon-separated hex per fingerprint, as `keytool` and the Play console
  // print them). Unset until the signing keys exist — the route 404s and
  // Android keeps opening https links in the browser, which is the honest
  // pre-release state. Play App Signing means the PLAY-side signer, not the
  // upload key, is what devices verify — both can be listed.
  ANDROID_APP_SIGNING_SHA256_FINGERPRINTS: z.string().optional(),

  // --- Camera availability ---
  // Rollout gate for self-serve camera setup through ProcureMate Desktop,
  // which bundles the Helper (PM-284). Keep false until installed acceptance
  // (PM-498) passes and the team opens self-serve. CAMERA_PREVIEW_EMAILS lets listed
  // people in meanwhile — see lib/camera/availability.ts.
  NEXT_PUBLIC_CAMERA_CONNECT_READY: z.enum(['true', 'false']).default('false'),
  // Per-tester preview allowlist: comma-separated emails that get the LIVE
  // camera surfaces while the master switch above is still 'false'. Unset ⇒
  // nobody, so the default is unchanged for every customer. Deliberately NOT
  // NEXT_PUBLIC — the (app) layout resolves it to a single boolean per session
  // so the list never ships in the client bundle. Retire it once the master
  // switch flips.
  CAMERA_PREVIEW_EMAILS: z.string().optional(),
  // Server-authoritative rollout gate. Fails closed even if the public UI flag
  // is accidentally enabled or a caller reaches the API directly. Whether camera
  // analysis is on has no switch of its own: it is `cloudRecognitionReady`
  // (the Gemini key and both prices), the answer the clip routes gate on.
  CAMERA_AGENT_PAIRING_ENABLED: z.enum(['true', 'false']).default('false'),
  // PM-546: enable only after the pinned local transport and physical phone /
  // Desktop acceptance. This never enables inventory auto-apply.
  CAMERA_PHONE_SETUP_ENABLED: z.enum(['true', 'false']).default('false'),
  // Physical acceptance can be restricted to named organizations while the
  // general rollout stays off. Server-only; unset/blank selects nobody.
  CAMERA_PHONE_SETUP_ORGANIZATION_IDS: z
    .string()
    .refine(
      (value) =>
        !value.trim() || value.split(',').every((id) => z.uuid().safeParse(id.trim()).success),
      { message: 'must be a comma-separated list of organization UUIDs' },
    )
    .optional(),
  // PM-396: facilities approved to send clips to Google. Unset/blank = none.
  CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: z
    .string()
    .refine(
      (value) =>
        value
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
          .every((id) => z.uuid().safeParse(id).success),
      { message: 'must be a comma-separated list of organization UUIDs' },
    )
    .optional(),
  // WS12-D3 (b): the organizations the Monday camera scorecard cron runs S0-S4,
  // S7 and S8 for (the test org), stored privately for 180 days. Unset/blank
  // runs only the all-organization S5 totals. Server-only.
  CAMERA_SCORECARD_ORG_IDS: z
    .string()
    .refine(
      (value) =>
        !value.trim() || value.split(',').every((id) => z.uuid().safeParse(id.trim()).success),
      { message: 'must be a comma-separated list of organization UUIDs' },
    )
    .optional(),
  CAMERA_AGENT_MIN_VERSION: z
    .string()
    .refine(isValidDottedVersion, {
      message: 'CAMERA_AGENT_MIN_VERSION must be a numeric dotted version',
    })
    .optional(),

  // --- Restock availability ---
  // Shopping is available by default. An explicit false temporarily withholds
  // Restock; checkout still enforces its own setup, role and approval guards.
  NEXT_PUBLIC_RESTOCK_READY: z.enum(['true', 'false']).default('true'),
  // Per-tester preview allowlist, read ONLY while the switch above is 'false':
  // comma-separated emails that still get the live Restock board then. With
  // the switch open (the default, any value but 'false') everyone gets the
  // board and this list is ignored; set false with no list ⇒ nobody. Deliberately
  // NOT NEXT_PUBLIC: the (app) layout resolves it to a single boolean per
  // session so the list never ships in the client bundle.
  RESTOCK_PREVIEW_EMAILS: z.string().optional(),

  // --- Observability ---
  NEXT_PUBLIC_POSTHOG_KEY: z.string().min(10).optional(),
  NEXT_PUBLIC_POSTHOG_HOST: z.string().url().default('https://us.i.posthog.com'),
  // Sentry — all optional; unset ⇒ the SDK no-ops (see sentry.*.config.ts).
  SENTRY_DSN: z.string().url().optional(),
  NEXT_PUBLIC_SENTRY_DSN: z.string().url().optional(),
  SENTRY_ORG: z.string().optional(),
  SENTRY_PROJECT: z.string().optional(),
  SENTRY_AUTH_TOKEN: z.string().optional(),

  // --- Rate limiting (Upstash Redis) — required in production, no-op without ---
  UPSTASH_REDIS_REST_URL: z.string().url().optional(),
  UPSTASH_REDIS_REST_TOKEN: z.string().min(10).optional(),

  // --- Stripe ---
  // Master switch for the post-trial paywall. OFF by default: an expired trial
  // will NOT lock the workspace (the (app) layout skips the /billing/locked
  // redirect) until billing is deliberately turned on. Flip to 'true' in the
  // env to start enforcing. (Added after an expired-trial batch silently locked
  // real orgs out of prod — billing isn't being enforced yet.)
  BILLING_ENFORCEMENT_ENABLED: z.enum(['true', 'false']).default('false'),
  STRIPE_SECRET_KEY: z.string().min(10).optional(),
  STRIPE_WEBHOOK_SECRET: z.string().min(10).optional(),
  // Recurring monthly Prices (STRIPE_PRICES in lib/stripe/client.ts): Starter $250/month,
  // Pro $500/month including one camera. Buildings, rooms and users are unlimited.
  // Shape-checked, not just non-empty: PM-426 shipped `STRIPE_PRICE_LOCATION_ADDON=price_…`
  // as the *value* (the whole .env line was pasted into the dashboard field), which a
  // `min(5)` string accepts happily and Stripe then rejects with `No such price`.
  STRIPE_PRICE_STARTER: stripePriceId('STRIPE_PRICE_STARTER').optional(),
  STRIPE_PRICE_PRO: stripePriceId('STRIPE_PRICE_PRO').optional(),
  // Recurring monthly Price: $100 per additional camera beyond the one Pro includes.
  STRIPE_PRICE_CAMERA: stripePriceId('STRIPE_PRICE_CAMERA').optional(),
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: z.string().min(10).optional(),

  // --- Retailer ordering (Zinc) ---
  // SECRET — places real orders on customers' own retailer accounts. Held to
  // the Stripe standard, NOT the Tavily standard: deliberately absent from
  // LENIENT_FEATURE_KEYS below, because a placeholder key that silently
  // disabled ordering would be indistinguishable from "nobody has connected a
  // retailer yet" — and the failure would only surface as orders that never
  // happen. Unset ⇒ every ordering route returns 503 not_configured and the
  // "Buy in ProcureMate" CTA does not render.
  ZINC_API_KEY: z.string().min(16).optional(),
  // Verifies inbound order webhooks (HMAC-SHA256 over the raw body). Required
  // alongside the API key: placing orders without being able to verify the
  // webhooks that report their outcome would strand every order in "placing".
  ZINC_WEBHOOK_SECRET: z.string().min(16).optional(),
  // What one Zinc Product API call (catalogue search) costs, in micro-dollars,
  // metered against the org's AI credit per successful call. Zinc publishes
  // $0.01, so the default is real money rather than "unknown".
  ZINC_PRODUCT_COST_PER_CALL_MICROS: z.coerce.number().int().min(0).default(10_000),
});

const schema = baseSchema.superRefine((env, context) => {
  if (env.NODE_ENV === 'production' && env.CAMERA_AGENT_MIN_VERSION === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['CAMERA_AGENT_MIN_VERSION'],
      message: 'CAMERA_AGENT_MIN_VERSION must be explicitly set in production',
    });
  }
});

export type Env = z.infer<typeof schema>;

/**
 * Optional third-party feature keys where a set-but-implausible value (below
 * the schema's own length floor) means "someone left a placeholder in", not
 * "config error". These are coerced to unset so the feature reports
 * "not configured" and the app still boots — a stub in Vercel must not take
 * the site down (PM-338). Only keys whose absence cleanly disables an
 * outbound integration belong here; secrets that authenticate inbound
 * requests or protect grants (CRON_SECRET, ROOM_QR_GRANT_SECRET, Stripe) stay
 * strict and still fail loudly.
 * Floors mirror the schema's `.min(N)` for each key.
 */
const LENIENT_FEATURE_KEYS: Record<string, number> = {
  ANTHROPIC_API_KEY: 10,
  GEMINI_API_KEY: 10,
  OPENAI_API_KEY: 10,
  TAVILY_API_KEY: 10,
  RESEND_API_KEY: 10,
  NEXT_PUBLIC_POSTHOG_KEY: 10,
};

let cached: Env | undefined;

export function getEnv(): Env {
  if (cached) return cached;

  // Treat empty-string env vars as unset. `FOO=` in a .env file is universally
  // taken to mean "not configured" (dotenv, docker-compose, k8s all agree),
  // but zod's `.min(N).optional()` rejects empty strings. Filtering here lets
  // optional fields fall through to their `.default(...)` or stay undefined.
  // Feature keys holding an obvious placeholder are treated as unset too.
  const cleaned: Record<string, string | undefined> = {};
  const placeholders: string[] = [];
  for (const [key, value] of Object.entries(process.env)) {
    const floor = LENIENT_FEATURE_KEYS[key];
    if (value !== '' && value !== undefined && floor !== undefined && value.length < floor) {
      cleaned[key] = undefined;
      placeholders.push(key);
      continue;
    }
    cleaned[key] = value === '' ? undefined : value;
  }

  const result = schema.safeParse(cleaned);
  if (result.success) {
    if (placeholders.length > 0) {
      console.warn(
        `[env] treating placeholder value(s) as unset: ${placeholders.join(', ')} — ` +
          'too short to be a real credential; the feature will report "not configured"',
      );
    }
    cached = result.data;
    return cached;
  }

  const issues = result.error.issues
    .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');
  const message = `Invalid environment variables:\n${issues}`;

  if (process.env.NODE_ENV === 'production') {
    throw new Error(message);
  }
  // Dev: warn loudly but don't crash — let the dev fix as they go.
  console.warn(`[env] ${message}`);
  cached = process.env as unknown as Env;
  return cached;
}

/**
 * Run validation eagerly at server boot. Safe to call multiple times — result
 * is cached after first call.
 */
export function validateEnv(): void {
  getEnv();
}

/** Clear the cached env. Test-only — lets a test mutate process.env and re-read. */
export function resetEnvCache(): void {
  cached = undefined;
}
