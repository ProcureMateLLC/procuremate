import { z } from 'zod';

export const ROOM_CATALOG_CONTRACT = 'room-catalog-v1';
export const ROOM_CATALOG_HEADER = 'X-ProcureMate-Clip-Contract';
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** Database snapshot of selection facts only; no stock counts or inferred pack sizes. */
export const roomProductCatalogSchema = z
  .object({
    contract: z.literal(ROOM_CATALOG_CONTRACT),
    snapshot_id: digest,
    room_id: z.string().uuid(),
    truncated: z.boolean(),
    items: z
      .array(
        z
          .object({
            inventory_item_id: z.string().uuid(),
            canonical_item_id: z.string().uuid().nullable(),
            display_name: z.string().max(500),
            canonical_name: z.string().max(500),
            brand: z.string().max(200),
            unit_name: z.string().max(80),
          })
          .strict(),
      )
      .max(100),
  })
  .strict()
  .refine(
    (catalog) =>
      (!catalog.truncated || catalog.items.length === 0) &&
      new Set(catalog.items.map((item) => item.inventory_item_id)).size === catalog.items.length,
    { message: 'a catalog cannot repeat IDs or offer an incomplete list' },
  );

export const productSelectionSchema = z
  .object({
    status: z.enum(['matched', 'not_on_list', 'uncertain']),
    inventory_item_id: z.string().uuid().nullable(),
  })
  .strict()
  .refine(
    (selection) => (selection.status === 'matched') === (selection.inventory_item_id !== null),
    { message: 'only matched selections carry an item ID' },
  );

export const catalogSelectionSchema = productSelectionSchema.safeExtend({
  contract: z.literal(ROOM_CATALOG_CONTRACT),
  snapshot_id: digest,
});

export type RoomProductCatalog = z.infer<typeof roomProductCatalogSchema>;
export type CatalogSelection = z.infer<typeof catalogSelectionSchema>;
