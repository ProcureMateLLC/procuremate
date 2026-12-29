import { z } from 'zod';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import { catalogSelectionSchema } from '@/lib/vision/room-product-catalog';
import {
  agreesWithStockTransition,
  measuredStockQuantity,
  quantityEvidenceSchema,
} from '@/lib/vision/clip-quantity';

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** Text only. The model/policy pair is checked by the DB, never trusted as an opt-in. */
export const semanticResultIngestSchema = z
  .object({
    contract: z.literal('semantic-v1'),
    camera_id: z.string().uuid(),
    agent_request_id: z.string().min(8).max(100),
    captured_at: z.string().datetime({ offset: true }),
    room_id: z.string().uuid(),
    config_revision: z.string().trim().min(1).max(300),
    observation: z
      .object({
        product: z
          .object({
            name: z.string().trim().min(1).max(120),
            brand: z.string().trim().max(80),
            variant: z.string().trim().max(80),
            size: z.string().trim().max(40),
            package_type: z.enum([
              'bag',
              'bottle',
              'box',
              'can',
              'carton',
              'jar',
              'packet',
              'each',
            ]),
          })
          .strict()
          // No size rule here: net quantity is ~3 mm print the camera cannot read, so
          // an empty size is normal. The database gate separately checks label
          // grounding and identity conflicts before creating an unlisted product.
          .refine((p) => p.name.toLocaleLowerCase() !== p.brand.toLocaleLowerCase(), {
            message: 'A brand alone does not identify a product',
          }),
        quantity: z.number().int().min(1).max(MAX_INFERENCE_DELTA_QUANTITY),
        quantity_basis: z.literal('package_count'),
        direction: z.enum(['added', 'taken']),
        model_id: digest,
        policy_id: digest,
      })
      .strict(),
    evidence: z
      .object({ pairs: z.number().int().min(1).max(4) })
      .strict()
      .optional(),
    catalog_selection: catalogSelectionSchema.optional(),
    quantity_evidence: quantityEvidenceSchema.optional(),
    observed_label: z
      .object({
        visible_text: z.string().trim().min(1).max(1200),
        identity_readable: z.literal(true),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((body) => Boolean(body.catalog_selection) === Boolean(body.observed_label), {
    message: 'Catalog selection and observed label must travel together',
  })
  .refine(
    (body) => {
      if (!body.quantity_evidence) return true;
      if (!body.catalog_selection || !body.observed_label) return false;
      const quantity = measuredStockQuantity(body.quantity_evidence, {
        ...body.observation.product,
        visible_text: body.observed_label.visible_text,
      });
      return (
        quantity === body.observation.quantity &&
        agreesWithStockTransition(
          body.quantity_evidence,
          quantity,
          body.observation.direction === 'taken' ? 'removed' : 'added',
        )
      );
    },
    {
      message: 'Stock evidence must support the measured quantity and transition',
    },
  );

export function buildSemanticResult(body: z.infer<typeof semanticResultIngestSchema>) {
  const observation = body.observation;
  const p = observation.product;
  const label = [p.brand, p.name, p.variant, p.size].filter(Boolean).join(' ');
  const taken = observation.direction === 'taken';
  return {
    summary: {
      contract: 'semantic-v1',
      event_type: 'product_change',
      subject: label,
      direction: taken ? 'out' : 'in',
      display_text: `${observation.quantity} ${label} ${taken ? 'taken' : 'added'}`,
      semantic: observation,
      ...(body.quantity_evidence ? { quantity_evidence: body.quantity_evidence } : {}),
      ...(body.catalog_selection
        ? {
            catalog_selection: body.catalog_selection,
            observed_label: body.observed_label,
          }
        : {}),
      review: {
        item_name: label,
        quantity: observation.quantity,
        direction: observation.direction,
      },
    },
    // No invented confidence or embedding-verification flags. This contract
    // has a separate accepted policy inside the SAME transactional result gate.
    deltas: [
      {
        class_name: label,
        quantity: taken ? -observation.quantity : observation.quantity,
        quantity_basis: observation.quantity_basis,
        unit_name: p.package_type,
      },
    ],
  };
}
