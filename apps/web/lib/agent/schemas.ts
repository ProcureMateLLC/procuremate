import { z } from 'zod';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import { semanticResultIngestSchema } from '@/lib/agent/semantic-result';

/**
 * The text-only results contract (PM-449). The helper decides everything
 * locally, so what it sends collapses to a short statement of fact: which
 * camera, which room, which item, taken or added, how many, how confident.
 *
 * Three outcomes, unambiguous on the wire:
 *  - `confident_change`  — the on-device pipeline is sure; carries `change`.
 *  - `unidentified_grab` — someone took something and the model could not
 *    safely say what; carries an optional plain-language `note`.
 *  - nothing-happened     — has NO shape here on purpose. A quiet check is
 *    never sent; recording quiet checks is part of how the old queue hit 79.
 *
 * `.strict()` at every level keeps this contract text-shaped: adding a field
 * is a deliberate act that fails tests, not a quiet extra key. Clips sent for
 * cloud identification (allowed since 2026-09-24) travel on a separate agent
 * route, not inside a result; evidence for the review queue will get its own
 * explicitly-typed carry when that lands.
 */
export const textResultIngestSchema = z
  .object({
    camera_id: z.string().uuid(),
    // Agent-supplied idempotency key: a re-delivered (buffered) result carries
    // the same value so the cloud dedupes the insert instead of double-applying.
    agent_request_id: z.string().min(8).max(100),
    captured_at: z.string().datetime({ offset: true }), // ISO 8601, Z or +hh:mm
    // The room the camera was watching AT CAPTURE, from the helper's synced
    // config. A buffered event can arrive after the camera moved rooms; the
    // capture-time room is the anchor, and ingest verifies it (see the route).
    room_id: z.string().uuid(),
    // Opaque room + monitoring-area identity from GET /api/agent/cameras.
    // Required on every result so stale queued facts are rejected before the
    // database gate after an admin moves a camera or edits its watched area.
    config_revision: z.string().trim().min(1).max(300),
    // Legacy pre-0.3.0 catalog identity, no longer verified. It stays on the
    // strict wire contract while any buffered change becomes a review hint.
    catalog_version: z.string().trim().min(1).max(300).optional(),
    outcome: z.enum(['confident_change', 'unidentified_grab']),
    change: z
      .object({
        // Legacy pre-0.3.0 matcher output, kept only as an unverified review
        // hint. A person must resolve it before any stock count changes.
        item_name: z.string().trim().min(1).max(200),
        quantity: z.number().finite().int().min(1).max(MAX_INFERENCE_DELTA_QUANTITY),
        direction: z.enum(['taken', 'added']),
        confidence: z.number().finite().min(0).max(1),
      })
      .strict()
      .optional(),
    review: z
      .object({
        // Only facts the local pipeline knows. Any omitted dimension is the
        // one small question the human answers; no image is added to the wire.
        item_name: z.string().trim().min(1).max(200).optional(),
        quantity: z.number().finite().int().min(1).max(MAX_INFERENCE_DELTA_QUANTITY),
        direction: z.enum(['taken', 'added']).optional(),
      })
      .strict()
      .optional(),
    note: z.string().trim().min(1).max(300).optional(),
    // PM-475: before/after pairs the helper stored LOCALLY for this event.
    // Only the count travels on this contract — the pictures are on the
    // facility machine today, behind the helper's own /evidence page — so the
    // review entry can offer "view the evidence on the facility computer".
    evidence: z
      .object({
        pairs: z.number().finite().int().min(1).max(4),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (result) => result.outcome !== 'confident_change' || result.catalog_version !== undefined,
    {
      message: 'a confident embedding change requires its matched catalog',
      path: ['catalog_version'],
    },
  )
  .refine((result) => (result.outcome === 'confident_change') === (result.change !== undefined), {
    message: 'change is required for confident_change and forbidden otherwise',
    path: ['change'],
  })
  .refine((result) => result.outcome !== 'confident_change' || result.review === undefined, {
    message: 'review is forbidden for confident_change',
    path: ['review'],
  });

export const agentResultIngestSchema = z.union([
  textResultIngestSchema,
  semanticResultIngestSchema,
]);

export const heartbeatSchema = z
  .object({
    agent_version: z.string().optional(),
    status: z.enum(['online', 'offline']).optional(),
    stop_reason: z.unknown().optional(),
    // Optional telemetry is validated separately so it cannot reject liveness.
    camera_counters: z.unknown().optional(),
    previous_exit: z.unknown().optional(),
    run_id: z.unknown().optional(),
    run_started_at: z.unknown().optional(),
    queued_results: z.unknown().optional(),
    camera_ids: z.array(z.string().uuid()).max(200).optional(),
    active_camera_ids: z.array(z.string().uuid()).max(200).optional(),
    // Explicit capture failures only. An omitted/starting camera is not failed.
    failed_camera_ids: z.array(z.string().uuid()).max(200).optional(),
    // A reason for a subset of those failures, never raw camera errors or credentials.
    login_rejected_camera_ids: z.array(z.string().uuid()).max(200).optional(),
    // Exact server marker seen by the generation that produced this health proof.
    // Malformed bounded strings are ignored per camera by the writer so one bad
    // stored marker cannot suppress every other camera's heartbeat.
    camera_resume_markers: z
      .record(z.string().uuid(), z.string().max(64))
      .refine((markers) => Object.keys(markers).length <= 400)
      .optional(),
    dropped_results_total: z.number().int().nonnegative().optional(),
    dropped_results_since_report: z.number().int().nonnegative().optional(),
    // Per-cause loss and question counters. Read by the route with
    // `lossCountersSchema.safeParse` (lib/agent/loss-counters.ts) so a
    // malformed counter can never fail the heartbeat.
    silent_losses: z.unknown().optional(),
    questions_by_cause: z.unknown().optional(),
    // Results held because the cloud refused them, by code (`readParkedResults`).
    parked_results: z.unknown().optional(),
    // Whether the Helper is reading reaches now. A watching camera keeps sending
    // frames while recognition is paused. Diagnostics never fail a heartbeat, so
    // anything but a boolean reads as unknown.
    recognition_ready: z.boolean().optional().catch(undefined),
    // Why not, in the sentence the Desktop window shows; same rule.
    recognition_fault: z.string().trim().min(1).max(300).optional().catch(undefined),
  })
  .refine(
    (body) => {
      const active = new Set(body.active_camera_ids ?? []);
      return !(body.failed_camera_ids ?? []).some((id) => active.has(id));
    },
    {
      path: ['failed_camera_ids'],
      message: 'A camera cannot report both fresh frames and capture failure.',
    },
  )
  .refine(
    (body) => {
      const failed = new Set(body.failed_camera_ids ?? []);
      return (body.login_rejected_camera_ids ?? []).every((id) => failed.has(id));
    },
    {
      path: ['login_rejected_camera_ids'],
      message: 'Login rejection requires a reported camera capture failure.',
    },
  )
  .refine(
    (body) => {
      const reported = new Set([
        ...(body.active_camera_ids ?? []),
        ...(body.failed_camera_ids ?? []),
      ]);
      return Object.keys(body.camera_resume_markers ?? {}).every((id) => reported.has(id));
    },
    {
      path: ['camera_resume_markers'],
      message: 'Resume proof requires a reported camera health state.',
    },
  );

export const pairStartSchema = z.object({
  token_hash: z.string().regex(/^[a-f0-9]{64}$/, 'token_hash must be a sha256 hex digest'),
  agent_version: z.string().max(50).optional(),
  refresh: z.boolean().optional().default(false),
});

export const pairPollSchema = z.object({
  token_hash: z.string().regex(/^[a-f0-9]{64}$/),
});

// The Helper opened this browser with its own fresh agent id in the URL —
// possession of that id IS the pairing proof (PM-481). No code, no typing.
export const pairClaimSchema = z.object({
  confirmed: z.literal(true),
  agent_id: z.string().uuid(),
  name: z.string().max(120).optional(),
});

const discoveredCameraSchema = z.object({
  // Python's typed discovery model serializes unknown optional values as null.
  // Accept that wire representation as well as omission so subnet-only cameras
  // (which often know only their IP) are not stranded before setup.
  agent_identity: z.string().min(1).max(512).nullish(),
  mac_address: z.string().max(64).nullish(),
  ip_address: z.string().max(64).nullish(),
  brand: z.string().max(120).nullish(),
  model: z.string().max(120).nullish(),
  onvif_service_url: z.string().max(512).nullish(),
  onvif_epr: z.string().trim().toLowerCase().min(1).max(500).nullish(),
  source: z.enum(['camera', 'nvr_channel']).nullish(),
  discovery_method: z.enum(['onvif', 'subnet', 'manual']).nullish(),
});

export const discoveredSchema = z.object({
  cameras: z.array(discoveredCameraSchema).max(200),
});
