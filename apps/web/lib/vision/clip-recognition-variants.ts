import { PRODUCTION_CLIP_POLICY, type ClipPolicy } from './clip-recognition';

/**
 * Eval-only prompt and generation variants of the cloud clip reader (camera model
 * workflow plan, PR-7 / M20, decision D22). Production never sends one: nothing
 * outside tests may import this module, so no route under `app/api/**` can reach
 * it (`__tests__/clip-recognition-variants.test.ts` fails if anything does).
 *
 * Each variant is production's policy with one named change, so a production
 * change carries into every variant. `__tests__/clip-recognition-contract.test.ts`
 * writes each one to `fixtures/camera/variants/<name>.json`, with an index of
 * them, and the camera evaluation reads one with `--contract-variant <name>`
 * (fixtures/camera/README.md, "Prompt variants"): its own policy id, its own
 * replies.
 *
 * Not here, deliberately: `media_resolution`. The plan tries it only if the R0
 * probe shows the endpoint honours it, and on 2026-10-10 the OpenAI-compatible
 * endpoint refused it with HTTP 400. Nor are there `ClipConfig` variants: those
 * change what the Helper cuts and would need a second Helper release.
 *
 * Promotion: copy the winner into `PRODUCTION_CLIP_POLICY`, delete it here,
 * regenerate (`npm --workspace @procuremate/web run contract:clip`), and merge only
 * between runs R2 and R5a. The new production policy id ends the R1/R2 campaign
 * (plan K2). Promoting the reach-window hint also means handing `{ reach: body.reach }`
 * to both request builders in `app/api/agent/recognize/route.ts`: `clipReadingRequest`
 * and the room-list `catalogClipReadingRequest` each take it. The policy ids need
 * nothing more: `clipPolicyId` and `catalogClipPolicyId` name the hint by its wording
 * and build no prompt for a clip.
 */

export interface ClipPolicyVariant {
  /** What `--contract-variant` names, and its fixture's file name. */
  readonly name: string;
  /** The one change from production, as the receipt states it. */
  readonly change: string;
  readonly policy: ClipPolicy;
}

/** D22's first variant: a reflection is never a package or a movement of its own. */
export const MIRROR_RULE = `A mirror, glass door or other shiny surface can show the storage area and its
products a second time. A reflection is never another package or another
movement: count and report only the real packages that leave or enter the
storage area itself.`;

/** D22's second: when the tracked hand was in the storage area, in the frames' clock. */
export const REACH_WINDOW_HINT = `A hand reached into the storage area from {reach_entry} to {reach_exit}. Look
closely at those frames for a product leaving or entering, but report every
movement in the clip and time each one by the frames.`;

/** `prompt` with `lines` added on their own before `anchor`, which must occur once. */
function addedBefore(prompt: string, anchor: string, lines: string): string {
  const at = prompt.indexOf(anchor);
  if (at < 0 || prompt.includes(anchor, at + 1)) {
    throw new Error(`a variant's anchor must occur once in the production prompt: ${anchor}`);
  }
  return `${prompt.slice(0, at)}${lines}\n${prompt.slice(at)}`;
}

const production = PRODUCTION_CLIP_POLICY;

/**
 * The output ceiling both reasoning-effort arms read with (WS4-T7). A higher effort
 * may think more, so neither arm is ever scored as a miss because production's 8192
 * cut it off. A reply that stays under 8192 reads exactly as it would at production's
 * ceiling, which the receipt shows (its largest output and the reads over 8192).
 */
export const EFFORT_ARM_MAX_TOKENS = 32_768;

/** The committed variants, in the plan's order (D22). */
export const CLIP_POLICY_VARIANTS: readonly ClipPolicyVariant[] = Object.freeze([
  Object.freeze({
    name: 'mirror-rule',
    change: 'adds one rule: a reflection in a mirror or glass is never another package or movement',
    policy: Object.freeze({
      ...production,
      prompt: addedBefore(
        production.prompt,
        'Reply only with the supplied JSON schema.',
        MIRROR_RULE,
      ),
    }),
  }),
  Object.freeze({
    name: 'reach-window-hint',
    change: "says when the tracked hand was in the storage area (the clip request's reach window)",
    policy: Object.freeze({
      ...production,
      prompt: addedBefore(
        production.prompt,
        'Report every time a person takes a product out of the storage area',
        REACH_WINDOW_HINT,
      ),
    }),
  }),
  Object.freeze({
    name: 'reasoning-effort-medium',
    change:
      "reasoning_effort medium instead of low, with max_tokens 32768 so thinking is never cut off; production's prompt",
    policy: Object.freeze({
      ...production,
      generation: Object.freeze({
        ...production.generation,
        reasoning_effort: 'medium' as const,
        max_tokens: EFFORT_ARM_MAX_TOKENS,
      }),
    }),
  }),
  Object.freeze({
    name: 'reasoning-effort-high',
    change:
      "reasoning_effort high instead of low, with max_tokens 32768 so thinking is never cut off; production's prompt",
    policy: Object.freeze({
      ...production,
      generation: Object.freeze({
        ...production.generation,
        reasoning_effort: 'high' as const,
        max_tokens: EFFORT_ARM_MAX_TOKENS,
      }),
    }),
  }),
]);
