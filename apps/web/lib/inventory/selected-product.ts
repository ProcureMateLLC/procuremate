import { z } from 'zod';
import { detectRetailer } from '@/lib/ordering/retailer';

/** Operator-confirmed listing identity; never a verified provider offer or purchase. */
export const selectedProductSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(500),
    brand: z.string().trim().max(120).nullable(),
    productUrl: z
      .string()
      .url()
      .max(2048)
      .refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password && !!detectRetailer(value);
      }, 'Choose a supported product page'),
    packSize: z.number().int().min(1).max(10_000),
    unit: z.string().trim().min(1).max(32),
    packPrice: z.number().positive().max(100_000),
    shipping: z.number().min(0).max(10_000).nullable(),
    targetItemId: z.uuid().nullable(),
    confirmExisting: z.boolean(),
    /**
     * The listing's photo from the same catalogue answer (PM-520). Not part of
     * the identity: a missing or unusable one is dropped, never refused.
     */
    imageUrl: z.string().max(2048).nullable().optional(),
  })
  .refine((value) => value.targetItemId === null || value.confirmExisting, {
    message: 'Confirm the exact product and counting unit before attaching this listing',
  });

export function selectedProductIdentity(value: z.infer<typeof selectedProductSchema>) {
  return {
    version: 'selected-listing-v1' as const,
    productUrl: value.productUrl,
    title: value.title,
    brand: value.brand,
    packSize: value.packSize,
    unit: value.unit,
  };
}

const orderedSelectionSchema = z.object({
  title: z.string().min(1),
  displayName: z.string().min(1),
  packSize: z.number().int().positive(),
  unit: z.string().min(1),
});

export function readOrderedSelection(value: unknown) {
  const parsed = orderedSelectionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
