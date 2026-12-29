import { z } from 'zod';
import { changeSourceText, type AutomaticChange } from '@/lib/inventory/timeline';

/**
 * Autonomous mode (PM-497, 2026-10-22): one workspace switch that lets a
 * clear camera change update a count without waiting in Review changes. The
 * database decides what "clear" means (`apply_semantic_camera_result`); this
 * module reads the switch and holds the words every surface uses for it.
 */

/** The two org settings `set_camera_autonomous_mode` writes together. */
export const AUTONOMOUS_MODE_SETTING_KEYS = [
  'vision.auto_apply_enabled',
  'vision.semantic_accepted_policy',
] as const;

export const AUTONOMOUS_MODE_TITLE = 'Update counts automatically';
export const AUTONOMOUS_MODE_EXPLANATION =
  'When the camera clearly sees stock taken or added, ProcureMate updates the count. It can also add a new product when it can read the label and count the shelf. Every change shows in Activity and can be undone.';
// True whether or not drift writes (20261023193000) are on for the workspace: a
// take whose count differs may then apply, flagged "Count may be off" on the item.
export const AUTONOMOUS_MODE_STILL_ASKS =
  'Unclear labels, uncertain package counts and changes that conflict with your records still ask you in Review changes. A count that may be off is flagged on the item.';
/** The Review changes header while the mode is on and something waits. */
export const AUTONOMOUS_MODE_REVIEW_HEADER =
  'Clear changes update counts automatically; these need you to check the item, package or count.';

export interface AutonomousMode {
  enabled: boolean;
}

export const AUTONOMOUS_MODE_OFF: AutonomousMode = { enabled: false };

// Only the record `set_camera_autonomous_mode` writes. An exact accepted
// policy (model, policy and receipt) is a different opt-in and is not this mode.
const autonomousPolicySchema = z.object({ mode: z.literal('autonomous') });

/** On only when the switch is on AND the autonomous record is there, as the gate reads it. */
export function readAutonomousMode(
  rows: readonly { key: string; value: unknown }[],
): AutonomousMode {
  const valueOf = (key: string) => rows.find((row) => row.key === key)?.value;
  if (valueOf('vision.auto_apply_enabled') !== true) return AUTONOMOUS_MODE_OFF;
  const policy = autonomousPolicySchema.safeParse(valueOf('vision.semantic_accepted_policy'));
  return policy.success ? { enabled: true } : AUTONOMOUS_MODE_OFF;
}

/** What `set_camera_autonomous_mode` answers. */
export const autonomousModeChangeSchema = z
  .object({ enabled: z.boolean(), changed_at: z.string() })
  .strict();

interface ChangeAttribution {
  source: string | null;
  actorId?: string | null;
  inferenceResultId?: string | null;
}

/**
 * A camera change no person approved: the gate wrote it, so the ledger row has
 * no person on it. A reviewer's approval records the reviewer.
 */
export function isAutomaticCameraChange(row: ChangeAttribution): boolean {
  return row.source === 'camera' && !row.actorId && Boolean(row.inferenceResultId);
}

/** The automatic attribution for a change row, or null when a person made or approved it. */
export function automaticChangeOf(
  row: ChangeAttribution,
  cameraNameByResult: ReadonlyMap<string, string>,
): AutomaticChange | null {
  if (!isAutomaticCameraChange(row)) return null;
  return { camera: cameraNameByResult.get(row.inferenceResultId ?? '') ?? null };
}

/**
 * Activity's source label: an automatic camera change names the camera that
 * made it; every other row keeps its usual label.
 */
export function changeSourceLabel(
  row: ChangeAttribution,
  cameraNameByResult: ReadonlyMap<string, string>,
): string {
  return changeSourceText(row.source, automaticChangeOf(row, cameraNameByResult));
}
