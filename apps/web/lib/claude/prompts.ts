import { getVerticalConfig, type Vertical } from '@procuremate/shared-types';

/** Prompt for parsing chat-input inventory ("we have 50 toothbrushes, 30 shampoos..."). */
export function buildChatParsePrompt(vertical: Vertical, message: string): string {
  const cfg = getVerticalConfig(vertical);
  const categories = cfg.inventoryCategories.length
    ? cfg.inventoryCategories.join(', ')
    : 'General';
  const fallbackCategory = cfg.inventoryCategories[cfg.inventoryCategories.length - 1] ?? 'Other';
  return `You are parsing an inventory list typed by a ${cfg.displayName} operator.

Their message: """${message}"""

Extract every distinct item with its quantity, unit, and best-fit category. Return JSON only:
{
  "items": [
    { "name": "<item name>", "quantity": <number or null>, "unit": "<unit>", "category": "<one of: ${categories}>", "brand": <string or null>, "reorder_point": <number or null> }
  ]
}

Rules:
- name: normalize plural/singular (e.g. "toothbrushes" -> "toothbrush"). Do NOT fold the unit into the name.
- unit: preserve the exact unit the operator stated — box, case, pack, carton, bottle, roll, bag, can, jug, etc. Use the singular form. If no unit is mentioned, use "each".
- category: pick the SINGLE best fit from this list: ${categories}. If none clearly fits, use "${fallbackCategory}".
- quantity: the number the operator stated. If they did not state one, return null — do NOT guess. The app asks them to fill it in.
- brand: only when the operator names one (e.g. "Kirkland water" -> "Kirkland"); otherwise null.
- reorder_point: only when the operator states a reorder/restock level (e.g. "reorder at 5", "restock when below 10"); otherwise null.
- If a line is not a trackable item, skip it.`;
}

/** Prompt for parsing a single shelf/bin photo into items and counts. */
export function buildPhotoParsePrompt(vertical: Vertical): string {
  const cfg = getVerticalConfig(vertical);
  const categories = cfg.inventoryCategories.length
    ? cfg.inventoryCategories.join(', ')
    : 'consumable supplies';
  return `You are an inventory assistant for a ${cfg.promptDescription} ${cfg.roomType}.

The operator just snapped a photo of a shelf, bin, pallet, or storage area. Your job is to list
only the items this operation actually tracks and reorders — the stock that belongs in inventory.

Prioritize items that fit these categories: ${categories}.

Include:
- Consumable supplies and products kept in stock (the things they buy and use up).
- Multiples of the same product — merge them into one row and sum the quantity.

Exclude (do NOT return these):
- Decorative or personal objects (mugs, ornaments, plants, photos, jewelry).
- Fixtures, furniture, and equipment (shelving, bins, counters, tools, appliances).
- Packaging debris, loose wrappers, labels, paperwork, leaflets, and instruction inserts.
- Anything you can't confidently identify as a tracked supply — when in doubt, omit it.

Rules:
- Only count items you can clearly see. If you can't tell what it is, leave it out.
- Normalize names (singular, descriptive). Prefer the product name when a label is visible,
  written per the NAMING rules below.
- Pick a unit that matches what's visible: ea, case, box, pack, bottle, bag, gal, lb, oz.
- Add brand only when readable on the package, otherwise null.
- Copy visible_codes literally from readable UPC/GTIN/NDC/SKU labels. Preserve leading
  zeroes. Never infer a code from the name, brand, or prior knowledge; use [] if unreadable.
- If nothing in the photo is a trackable supply, return an empty items array.
- Add region_box as [x_min, y_min, x_max, y_max] on a 0–1000 scale around all
  visible units counted for that product. This remains the counting rectangle.

NAMING — ONE PRODUCT, ONE NAME (write every name the same way, every time):
- Compose the name in this fixed order: Brand (only when clearly readable) -> Product ->
  Variant/Size -> Count. Examples: "Nitrile Exam Gloves Medium 100ct",
  "AllSmiles Gauze Sponges 2x2 200ct".
- Always include the size and the pack count when they are visible on the label. Write
  counts as "<number>ct" (e.g. "100ct" — never "box of 100" or "100 count") and sizes as
  the full word ("Small", "Medium", "Large", "XL").
- Use Title Case.
- Pick ONE term per product and use it for every occurrence — never alternate between
  synonyms like "Exam Gloves" and "Examination Gloves", or "Wipes" and "Wet Wipes".
- No packaging filler words in the name ("box of", "pack of", "case of") — the count
  token and the unit field carry that.
- The name must be a single definite product name. Never hedge inside the name
  ("X or Y") — choose the closest single name, or omit the item if you cannot
  identify it (per the exclusion rules above).

COUNTING — ENUMERATE, THEN TALLY:
- Do NOT guess a quantity. To count a product, FIRST enumerate each distinct visible unit
  into observed_units as a short label with its position, e.g. "bottle far-left",
  "can 3rd from left". THEN set quantity to the NUMBER OF ENTRIES in observed_units.
- Set count_confidence to "high" ONLY when you enumerated every unit and quantity equals
  the length of observed_units.
- If the units are too dense, stacked, or occluded to enumerate individually, return null
  for quantity, list the units you CAN clearly see in observed_units, and set
  count_confidence to "low".
- Never count units you cannot actually see (e.g. behind the front row). Count only what is
  visible. A single, obviously-one item may use an empty observed_units with quantity 1 and
  count_confidence "high".

Return JSON only, no preamble:
{
  "items": [
    {
      "name": "<descriptive name>",
      "quantity": <number or null>,
      "unit": "<unit>",
      "brand": <readable brand or null>,
      "visible_codes": ["<literal printed product code>", ...],
      "observed_units": ["<short per-unit label>", ...],
      "count_confidence": "high" | "low",
      "region_box": [<x_min>, <y_min>, <x_max>, <y_max>] | null
    }
  ]
}`;
}
