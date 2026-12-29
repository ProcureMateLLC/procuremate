import type { MobileScanAnalysis, MobileScanItem } from '@procuremate/shared-types';

type RecordValue = Record<string, unknown>;

function asRecord(value: unknown): RecordValue | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : null;
}

function suggestion(value: unknown): MobileScanItem['suggestion'] {
  const raw = asRecord(value);
  if (
    !raw ||
    typeof raw.id !== 'string' ||
    typeof raw.name !== 'string' ||
    typeof raw.score !== 'number' ||
    (raw.via !== 'code' && raw.via !== 'alias' && raw.via !== 'name')
  ) {
    return null;
  }
  // Installed phone builds accept only code/name. A learned alias is a name
  // match; keep its item and score without introducing a new wire enum value.
  return {
    id: raw.id,
    name: raw.name,
    score: raw.score,
    via: raw.via === 'code' ? 'code' : 'name',
  };
}

/** Normalize photo-scan and photo-parse output for every scan client. */
export function normalizeScanResult(value: unknown): MobileScanAnalysis {
  const response = asRecord(value);
  if (!response || !Array.isArray(response.items)) throw new Error('Invalid scan response');
  const items: MobileScanItem[] = [];
  for (const entry of response.items) {
    const raw = asRecord(entry);
    if (!raw) continue;
    const match = suggestion(raw.suggestion);
    const detectedName =
      typeof raw.name === 'string'
        ? raw.name.trim()
        : typeof raw.product_name === 'string'
          ? raw.product_name.trim()
          : '';
    const name = match?.via === 'code' ? match.name : detectedName;
    if (!name) continue;
    const codeValues = [raw.canonical_codes, raw.visible_codes].reduce<unknown[]>(
      (all, codes) => (Array.isArray(codes) ? all.concat(codes) : all),
      [],
    );
    const codes = [
      ...new Set(
        codeValues
          .filter((code): code is string => typeof code === 'string')
          .map((code) => code.trim())
          .filter(Boolean),
      ),
    ];
    const quantity =
      typeof raw.quantity === 'number' && Number.isSafeInteger(raw.quantity) && raw.quantity >= 0
        ? raw.quantity
        : null;
    const unit =
      typeof raw.unit === 'string'
        ? raw.unit.trim()
        : typeof raw.unit_name === 'string'
          ? raw.unit_name.trim()
          : '';
    items.push({
      name,
      quantity,
      unit: unit || 'each',
      brand: typeof raw.brand === 'string' && raw.brand.trim() ? raw.brand.trim() : null,
      codes,
      countConfidence: quantity !== null && raw.count_confidence === 'high' ? 'high' : 'low',
      suggestion: match,
    });
  }
  // Preserve the historical label on an old cached reading, but every fresh
  // scan is now produced by Claude.
  return { engine: response.engine === 'roboflow' ? 'roboflow' : 'claude', items };
}
