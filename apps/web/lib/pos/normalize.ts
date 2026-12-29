import { convertQuantity } from '@procuremate/shared-types';
import {
  posSnapshotSchema,
  type PosLine,
  type PosObservation,
  type PosSnapshot,
} from './contracts';

type Cutover =
  'historical_only' | 'count_reconciliation_only' | 'awaiting_cutover_protocol' | 'unknown_cutoff';
export interface PosShadowLine {
  id: string;
  label: string;
  catalogItemId: string | null;
  variantKey: string | null;
  inventoryItemId: string | null;
  unit: string | null;
  observedQuantity: string | null;
  observedUnit: string | null;
  quantityDelta: string | null;
  stockDelta: '0';
  status: 'observation' | 'mapping_required';
  reason: string | null;
  cutover: Cutover;
  authority: string;
}
export interface PosShadowRevision {
  observationId: string;
  provider: string;
  connectionId: string;
  objectId: string;
  revision: string;
  kind: PosSnapshot['kind'];
  occurredAt: string | null;
  businessDate: string | null;
  ingestedAt: string;
  status: 'observation' | 'revision_ambiguous' | 'restricted' | 'missing_date';
  reason: string | null;
  lines: PosShadowLine[];
}
interface Demand {
  observationId: string;
  sourceReceiptId: string;
  inventoryItemId: string;
  occurredAt: string | null;
  businessDate: string | null;
  quantityDelta: string;
  unit: string;
  subtype: 'sale';
  shadow: true;
}

function mappedQuantity(line: PosLine): { quantity: bigint | null; reason: string | null } {
  if (line.unsupported)
    return {
      quantity: null,
      reason: `Unsupported ${line.unsupported}; verify the exact product and unit.`,
    };
  if (line.quantity === null || line.unit === null)
    return { quantity: null, reason: 'Quantity or unit is unknown.' };
  if (line.quantity.startsWith('-'))
    return {
      quantity: null,
      reason:
        'Negative source quantity is preserved as a deficit or correction needing reconciliation.',
    };
  if (line.quantity.includes('.'))
    return {
      quantity: null,
      reason: 'Fractional POS units require a separately supported mapping.',
    };
  const m = line.mapping;
  if (m === null) return { quantity: null, reason: 'Exact product mapping is missing.' };
  if (
    line.catalogItemId !== m.catalogItemId ||
    line.variantKey !== m.variantKey ||
    line.unit !== m.conversion.fromUnit
  )
    return {
      quantity: null,
      reason:
        'Verify this exact POS product, variant and counting unit. A similar name is not a match.',
    };
  try {
    const converted = convertQuantity(line.quantity, line.unit, m.conversion.toUnit, m.conversion);
    if (converted === null || converted.includes('.')) throw Error('Fractional base count');
    return { quantity: BigInt(converted), reason: null };
  } catch {
    return {
      quantity: null,
      reason: 'The verified conversion does not produce supported whole counting units.',
    };
  }
}
function cutover(line: PosLine, s: PosSnapshot): Cutover {
  const a = line.authority,
    m = line.mapping;
  if (m === null) return 'unknown_cutoff';
  if (
    !a?.anchor ||
    a.productId !== m.productId ||
    a.roomId !== m.roomId ||
    a.mappingVersion !== m.version ||
    !s.occurredAt
  )
    return 'unknown_cutoff';
  if (Date.parse(s.occurredAt) <= Date.parse(a.anchor.asOf)) return 'historical_only';
  return a.mode === 'upstream_count_reconciled'
    ? 'count_reconciliation_only'
    : 'awaiting_cutover_protocol';
}
function identity(line: PosLine) {
  return JSON.stringify([
    line.catalogItemId,
    line.variantKey,
    line.unit,
    line.mapping,
    line.authority,
  ]);
}

/** Rebuildable shadow comparisons only. No database, stock writes or live cutover eligibility. */
export function buildPosShadowReview(observations: readonly PosObservation[]) {
  if (new Set(observations.map((o) => o.organizationId)).size > 1)
    throw Error('POS shadow scope mismatch');
  const groups = new Map<string, PosObservation[]>();
  for (const observation of observations) {
    const value = { ...observation, snapshot: posSnapshotSchema.parse(observation.snapshot) };
    const key = JSON.stringify([
      value.provider,
      value.connectionId,
      value.snapshot.kind,
      value.snapshot.objectId,
    ]);
    const group = groups.get(key) ?? [];
    // Delivery provenance lives in P14. Equivalent economic snapshots are compared once here.
    if (!group.some((o) => JSON.stringify(o.snapshot) === JSON.stringify(value.snapshot)))
      group.push(value);
    groups.set(key, group);
  }
  const revisions: PosShadowRevision[] = [],
    demand: Demand[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => {
      const x = a.snapshot.revision.sequence,
        y = b.snapshot.revision.sequence;
      if (x === null || y === null) return a.id.localeCompare(b.id);
      return BigInt(x) < BigInt(y) ? -1 : BigInt(x) > BigInt(y) ? 1 : 0;
    });
    const seenSequences = new Set<string>(),
      seenRevisionIds = new Set<string>();
    const identities = new Map<string, string>();
    const unresolvedLines = new Set<string>();
    let ambiguous = false;
    const original = group[0]?.snapshot;
    for (const o of group) {
      const s = o.snapshot,
        seq = s.revision.sequence;
      if (seq === null || seenSequences.has(seq) || seenRevisionIds.has(s.revision.id))
        ambiguous = true;
      if (seq !== null) seenSequences.add(seq);
      seenRevisionIds.add(s.revision.id);
      if (
        s.kind !== 'maintained_count' &&
        (s.occurredAt !== original?.occurredAt || s.businessDate !== original.businessDate)
      )
        ambiguous = true;
      for (const line of s.lines) {
        if (s.kind !== 'financial_refund' && mappedQuantity(line).quantity === null)
          unresolvedLines.add(line.id);
        const before = identities.get(line.id),
          next = identity(line);
        if (before !== undefined && before !== next) ambiguous = true;
        identities.set(line.id, next);
      }
    }
    // A restricted predecessor cannot be laundered into eligible derived history.
    const restricted = group.some((o) => !o.snapshot.eligibility.ownAnalytics);
    let previous: PosSnapshot | null = null;
    for (const o of group) {
      const s = o.snapshot;
      const missingDate = !s.occurredAt && !s.businessDate;
      const status = ambiguous
        ? 'revision_ambiguous'
        : restricted
          ? 'restricted'
          : missingDate
            ? 'missing_date'
            : 'observation';
      const reason = ambiguous
        ? 'Resolve authoritative revision order, conflicting content or changed mapping before using these observations.'
        : restricted
          ? 'Source rights do not permit own-company analytics for this derived history.'
          : missingDate
            ? 'Original event time is unknown. Ingestion time is not a demand date.'
            : null;
      const current = new Map(s.lines.map((l) => [l.id, l]));
      const old = new Map(previous?.lines.map((l) => [l.id, l]) ?? []);
      const lines: PosShadowLine[] = [];
      for (const id of new Set([...current.keys(), ...old.keys()])) {
        const source = current.get(id) ?? old.get(id)!;
        const next = mappedQuantity(source);
        const beforeLine = old.get(id);
        const before = beforeLine ? mappedQuantity(beforeLine) : { quantity: 0n, reason: null };
        const refund = s.kind === 'financial_refund';
        const hasMapping =
          refund ||
          (!unresolvedLines.has(id) && next.quantity !== null && before.quantity !== null);
        const priorQuantity = previous?.state === 'voided' ? 0n : before.quantity;
        const nextQuantity = !current.has(id) || s.state === 'voided' ? 0n : next.quantity;
        const delta =
          status !== 'observation'
            ? null
            : refund
              ? '0'
              : s.kind === 'maintained_count' && !beforeLine
                ? null
                : hasMapping && nextQuantity !== null && priorQuantity !== null
                  ? (nextQuantity - priorQuantity).toString()
                  : null;
        const row: PosShadowLine = {
          id,
          label: source.label,
          catalogItemId: source.catalogItemId,
          variantKey: source.variantKey,
          inventoryItemId: !refund && hasMapping ? (source.mapping?.inventoryItemId ?? null) : null,
          unit: source.mapping?.conversion.toUnit ?? source.unit,
          observedQuantity: current.has(id) ? source.quantity : '0',
          observedUnit: source.unit,
          quantityDelta: delta,
          stockDelta: '0',
          status: hasMapping ? 'observation' : 'mapping_required',
          reason: refund
            ? 'Financial refund only; no physical return or supplier purchase is inferred.'
            : (next.reason ??
              before.reason ??
              (unresolvedLines.has(id)
                ? 'Another revision needs exact unit mapping; derived history is held.'
                : null)),
          cutover: cutover(source, s),
          authority: source.authority?.mode ?? 'undeclared',
        };
        lines.push(row);
        if (s.kind === 'sale' && delta !== null && delta !== '0' && row.inventoryItemId && row.unit)
          demand.push({
            observationId: o.id,
            sourceReceiptId: o.sourceReceiptId,
            inventoryItemId: row.inventoryItemId,
            occurredAt: s.occurredAt,
            businessDate: s.businessDate,
            quantityDelta: delta,
            unit: row.unit,
            subtype: 'sale',
            shadow: true,
          });
      }
      revisions.push({
        observationId: o.id,
        provider: o.provider,
        connectionId: o.connectionId,
        objectId: s.objectId,
        revision: s.revision.id,
        kind: s.kind,
        occurredAt: s.occurredAt,
        businessDate: s.businessDate,
        ingestedAt: o.ingestedAt,
        status,
        reason,
        lines,
      });
      previous = s;
    }
  }
  return {
    mode: 'shadow' as const,
    stockEffects: 0 as const,
    supplierSpendEffect: 'none' as const,
    revisions,
    demand,
  };
}
export type PosShadowReview = ReturnType<typeof buildPosShadowReview>;
