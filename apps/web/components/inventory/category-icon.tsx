/**
 * Monochrome category icon. One source of truth for the inventory list and
 * the Add-Item sheet — replaces the old emojiForItem helper. Categories
 * mirror the design's CATEGORIES list; unknown categories fall back to
 * the generic "other" box.
 */

const CATEGORY_KEYS = ['food', 'hygiene', 'meds', 'cleaning', 'linens', 'other'] as const;
export type CategoryKey = (typeof CATEGORY_KEYS)[number];

/**
 * The canonical, user-facing category list — one source of truth for every
 * surface that offers or labels a category (Add-Item sheet, item edit sheet,
 * and the inventory list's inline category picker). Order matters (it's the
 * menu order); labels are the display strings for the fixed keys.
 */
export const CATEGORIES: { id: CategoryKey; label: string }[] = [
  { id: 'food', label: 'Food' },
  { id: 'hygiene', label: 'Hygiene' },
  { id: 'meds', label: 'Meds' },
  { id: 'cleaning', label: 'Cleaning' },
  { id: 'linens', label: 'Linens' },
  { id: 'other', label: 'Other' },
];

/** Display label for a stored category string: the fixed label when it's one of
 *  the canonical keys, otherwise the raw value capitalized (a custom category). */
export function categoryLabel(category: string | null | undefined): string | null {
  if (!category) return null;
  const hit = CATEGORIES.find((c) => c.id === category.toLowerCase());
  if (hit) return hit.label;
  return category.charAt(0).toUpperCase() + category.slice(1);
}

/**
 * Normalize a typed or picked category to what we store: the canonical id when
 * it matches one of the fixed categories (by id or label, case-insensitive) so
 * it stays consistent with the inline picker, otherwise the trimmed free text as
 * a custom category. Empty input → null (no category).
 */
export function normalizeCategoryInput(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  const lower = t.toLowerCase();
  const hit = CATEGORIES.find((c) => c.id === lower || c.label.toLowerCase() === lower);
  return hit ? hit.id : t;
}

/** Loose category mapping — falls back to 'other'. Matches the buckets used by the Add-Item sheet. */
export function categoryKeyFor(category?: string | null, displayName?: string | null): CategoryKey {
  const text = `${displayName ?? ''} ${category ?? ''}`.toLowerCase();
  if (/food|snack|water|bottle|drink|juice|bread|rice|pasta|cereal|granola|oat|soup|can/.test(text))
    return 'food';
  if (/hygiene|soap|shampoo|toothbrush|deodor|wipe|sanitiz|mask|glove|tp|toilet paper/.test(text))
    return 'hygiene';
  if (
    /meds|medic|pharm|drug|pill|tablet|ibuprofen|tylenol|aspirin|bandage|gauze|first aid/.test(text)
  )
    return 'meds';
  if (/cleaning|bleach|detergent|spray|cleaner|cloth|microfiber|rag/.test(text)) return 'cleaning';
  if (/linen|blanket|towel|pillow|sheet|bedding/.test(text)) return 'linens';
  if (CATEGORY_KEYS.includes((category ?? '').toLowerCase() as CategoryKey)) {
    return (category ?? '').toLowerCase() as CategoryKey;
  }
  return 'other';
}

export function CategoryIcon({ id, size = 22 }: { id: CategoryKey; size?: number }) {
  const common = {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none' as const,
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  switch (id) {
    case 'food':
      return (
        <svg {...common}>
          <path d="M4 13c0-4 3-7 8-7s8 3 8 7" />
          <path d="M3 13h18" />
          <path d="M5 17h14" />
          <path d="M7 21h10" />
        </svg>
      );
    case 'hygiene':
      return (
        <svg {...common}>
          <path d="M12 3c-2.5 3.5-5 6-5 9a5 5 0 0 0 10 0c0-3-2.5-5.5-5-9z" />
        </svg>
      );
    case 'meds':
      return (
        <svg {...common}>
          <rect x="3" y="8" width="18" height="8" rx="4" transform="rotate(-30 12 12)" />
          <path d="M9 6.5l6 11" transform="rotate(-30 12 12)" />
        </svg>
      );
    case 'cleaning':
      return (
        <svg {...common}>
          <path d="M10 3h4v3h-4z" />
          <path d="M9 6h6l1 3v11a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V9z" />
          <path d="M9 13h6" />
        </svg>
      );
    case 'linens':
      return (
        <svg {...common}>
          <path d="M3 17v-4a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v4" />
          <path d="M3 17h18v3H3z" />
          <path d="M7 10V8a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v2" />
        </svg>
      );
    case 'other':
      return (
        <svg {...common}>
          <path d="M3 7l9-4 9 4-9 4z" />
          <path d="M3 7v10l9 4 9-4V7" />
          <path d="M12 11v10" />
        </svg>
      );
  }
}
