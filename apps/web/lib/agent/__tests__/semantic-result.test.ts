import { describe, expect, it } from 'vitest';
import { agentResultIngestSchema } from '../schemas';
import { buildSemanticResult, semanticResultIngestSchema } from '../semantic-result';

const event = {
  contract: 'semantic-v1',
  camera_id: '11111111-1111-4111-a111-111111111111',
  room_id: '22222222-2222-4222-a222-222222222222',
  agent_request_id: 'semantic-event-1',
  captured_at: '2026-09-02T10:00:00Z',
  config_revision: 'monitoring-v1:test',
  observation: {
    product: { name: 'Rice', brand: 'Acme', variant: 'Brown', size: '1 kg', package_type: 'bag' },
    quantity: 3,
    quantity_basis: 'package_count',
    direction: 'added',
    model_id: `sha256:${'a'.repeat(64)}`,
    policy_id: `sha256:${'b'.repeat(64)}`,
  },
};
const catalogSelection = {
  contract: 'room-catalog-v1',
  snapshot_id: `sha256:${'c'.repeat(64)}`,
  status: 'matched',
  inventory_item_id: '33333333-3333-4333-a333-333333333333',
};
const observedLabel = { visible_text: 'ACME Rice Brown 1 kg', identity_readable: true };

describe('semantic product result contract', () => {
  const quantityEvidence = {
    kind: 'individual',
    packages_moved: 3,
    units_per_package: 1,
    label_text: '',
    before: 0,
    after: 3,
  };
  it('preserves independently checked stock evidence through the existing result builder', () => {
    const result = semanticResultIngestSchema.safeParse({
      ...event,
      catalog_selection: catalogSelection,
      observed_label: observedLabel,
      quantity_evidence: quantityEvidence,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(buildSemanticResult(result.data).summary).toHaveProperty(
      'quantity_evidence',
      quantityEvidence,
    );
  });
  it.each([
    { ...quantityEvidence, after: 4 },
    { ...quantityEvidence, units_per_package: 2, after: 6 },
    { ...quantityEvidence, before: null },
  ])('refuses inconsistent stock evidence on ingest: %j', (quantity_evidence) => {
    expect(
      semanticResultIngestSchema.safeParse({
        ...event,
        catalog_selection: catalogSelection,
        observed_label: observedLabel,
        quantity_evidence,
      }).success,
    ).toBe(false);
  });
  it('preserves measured packages without inventing confidence or a catalog version', () => {
    const parsed = semanticResultIngestSchema.parse(event);
    expect(agentResultIngestSchema.safeParse(event).success).toBe(true);
    const result = buildSemanticResult(parsed);
    expect(result.deltas).toEqual([
      {
        class_name: 'Acme Rice Brown 1 kg',
        quantity: 3,
        quantity_basis: 'package_count',
        unit_name: 'bag',
      },
    ]);
    expect(result.summary.semantic).toEqual(event.observation);
    expect(result.summary.review.quantity).toBe(3);
  });

  it('preserves a measured removal sign', () => {
    const parsed = semanticResultIngestSchema.parse({
      ...event,
      observation: { ...event.observation, direction: 'taken' },
    });
    expect(buildSemanticResult(parsed).deltas[0]?.quantity).toBe(-3);
  });

  it('keeps the selected row separate from the observed label and signed package count', () => {
    const parsed = semanticResultIngestSchema.parse({
      ...event,
      observation: { ...event.observation, direction: 'taken' },
      catalog_selection: catalogSelection,
      observed_label: observedLabel,
    });
    const result = buildSemanticResult(parsed);
    expect(result.summary).toMatchObject({
      catalog_selection: catalogSelection,
      observed_label: observedLabel,
    });
    expect(Object.keys(result.summary.semantic)).toHaveLength(6);
    expect(result.summary.semantic.product).toEqual(event.observation.product);
    expect(result.summary.review.item_name).toBe('Acme Rice Brown 1 kg');
    expect(result.deltas[0]?.quantity).toBe(-3);
    const legacy = buildSemanticResult(semanticResultIngestSchema.parse(event));
    expect(legacy.summary).not.toHaveProperty('catalog_selection');
    expect(legacy.summary).not.toHaveProperty('observed_label');
  });

  it.each([
    { catalog_selection: catalogSelection },
    { observed_label: observedLabel },
    {
      catalog_selection: catalogSelection,
      observed_label: { ...observedLabel, identity_readable: false },
    },
    {
      catalog_selection: { ...catalogSelection, status: 'uncertain' },
      observed_label: observedLabel,
    },
    {
      catalog_selection: { ...catalogSelection, inventory_item_id: 'not-an-id' },
      observed_label: observedLabel,
    },
    { catalog_selection: catalogSelection, observed_label: { ...observedLabel, image: 'base64' } },
  ])('refuses incomplete or malformed selection evidence', (extra) => {
    expect(agentResultIngestSchema.safeParse({ ...event, ...extra }).success).toBe(false);
  });

  it.each([0, -1, 1.5, 1000001, '2', null])('refuses malformed quantity %s', (quantity) => {
    expect(
      agentResultIngestSchema.safeParse({
        ...event,
        observation: { ...event.observation, quantity },
      }).success,
    ).toBe(false);
  });

  it.each([
    { ...event, image: 'data:image/jpeg;base64,abc' },
    { ...event, observation: { ...event.observation, confidence: 0.99 } },
    { ...event, observation: { ...event.observation, quantity_basis: 'base_units' } },
    { ...event, observation: { ...event.observation, model_id: 'unverified' } },
    { ...event, observation: { ...event.observation, direction: null } },
    {
      ...event,
      observation: {
        ...event.observation,
        product: { ...event.observation.product, image: 'abc' },
      },
    },
    {
      ...event,
      observation: {
        ...event.observation,
        product: { ...event.observation.product, name: 'Acme' },
      },
    },
  ])('rejects extra imagery, invented authority and incomplete identity', (invalid) => {
    expect(agentResultIngestSchema.safeParse(invalid).success).toBe(false);
  });

  it('accepts a packaged product whose size the camera could not read', () => {
    // Net quantity is ~3 mm print: illegible at camera distance, and the on-device
    // reader invents one when pressed. The database gate, not this schema, decides
    // what a size-less reading may do (recognise a stocked product, never create one).
    const sizeless = {
      ...event,
      observation: {
        ...event.observation,
        product: { ...event.observation.product, size: '', package_type: 'bottle' },
      },
    };
    expect(agentResultIngestSchema.safeParse(sizeless).success).toBe(true);
    const result = buildSemanticResult(semanticResultIngestSchema.parse(sizeless));
    expect(result.deltas[0]?.class_name).toBe('Acme Rice Brown');
    expect(result.summary.subject).toBe('Acme Rice Brown');
  });
});
