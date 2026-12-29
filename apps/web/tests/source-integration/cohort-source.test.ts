import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import { retainPurchaseFile, confirmRetainedPurchaseFile } from '@/lib/sources/purchase-files';
import { createCohortSource } from '@/lib/buy/cohort-source';
import { rebuildCohort } from '@/lib/buy/cohort-build';
import { buildCohort, cohortBatchSchema } from '@/lib/buy/cohort';

const url = process.env.SOURCE_TEST_URL;
const anon = process.env.SOURCE_TEST_ANON_KEY;
const key = process.env.SOURCE_TEST_SERVICE_KEY;
const container = process.env.SOURCE_TEST_DB_CONTAINER;
if (
  !url ||
  !anon ||
  !key ||
  !container ||
  process.env.SOURCE_TEST_OWNED !== 'true' ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname) ||
  new URL(url).protocol !== 'http:'
)
  throw Error('Explicit owned local Supabase and its Docker container required');
const inspected = JSON.parse(
  execFileSync('docker', ['inspect', container], { encoding: 'utf8', windowsHide: true }),
) as {
  Config: { Labels: Record<string, string> };
  NetworkSettings: { Ports: Record<string, { HostPort: string }[]> };
}[];
if (
  !inspected[0]?.Config.Labels['com.supabase.cli.project']?.startsWith('pmv2-') ||
  inspected[0].NetworkSettings.Ports['5432/tcp']?.[0]?.HostPort !==
    String(Number(new URL(url).port) + 1)
)
  throw Error('Owned local database identity/port mismatch');
// Test-only schema-owner provisioning. No application-role grant or production
// helper exists. All authorization/retention/posting below uses real Auth/RPCs.
const sql = (query: string) =>
  execFileSync(
    'docker',
    [
      'exec',
      '-i',
      container,
      'psql',
      '-X',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-Atq',
    ],
    {
      input: query,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  ).trim();
const q = (value: string) => `'${value.replaceAll("'", "''")}'`;
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient<Database>(url, key, options);
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
async function operator() {
  const email = `cohort-${randomUUID()}@example.test`,
    password = `Local-${randomUUID()}!`;
  const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw Error('Synthetic Auth creation failed');
  const org = await service
    .from('organizations')
    .insert({ name: 'Synthetic cohort only', vertical: 'other' })
    .select('id')
    .single();
  if (org.error) throw org.error;
  const member = await service.from('users').upsert({
    id: created.data.user.id,
    organization_id: org.data.id,
    email,
    name: 'Synthetic owner',
    role: 'owner',
  });
  if (member.error) throw member.error;
  const sb = createClient<Database>(url!, anon!, options);
  expect((await sb.auth.signInWithPassword({ email, password })).error).toBeNull();
  return { sb, organizationId: org.data.id, userId: created.data.user.id };
}
type Operator = Awaited<ReturnType<typeof operator>>;
let reviewer: Operator, owner: Operator, foreign: Operator;
const mapping = {
  id: 'id',
  kind: 'kind',
  date: 'date',
  supplier: 'supplier',
  currency: 'currency',
  exponent: 'exponent',
  amountMinor: 'amountMinor',
  reference: null,
  description: null,
  category: null,
  relatedRecordId: null,
  inventoryItemId: 'inventoryItemId',
};
let quarter = '2026-Q3';
let businessDate = '2026-07-10';
async function verifyBusiness(who: Operator, identity = randomUUID()) {
  const r = await reviewer.sb.rpc('review_procurement_cohort_source_v1', {
    p_command: {
      action: 'verify_business',
      organizationId: who.organizationId,
      identityDigest: hash(identity),
      reference: 'Synthetic independent-business evidence; not real rights',
      expiresAt,
    },
  });
  expect(r.error).toBeNull();
}
async function file(who: Operator, product: string) {
  const item = await who.sb.rpc('create_inventory_item', {
    p_canonical_item_id: product,
    p_display_name: 'Synthetic exact product',
    p_initial_quantity: 0,
    p_source: 'manual',
  });
  if (item.error || !item.data) throw item.error;
  const recordId = randomUUID();
  const content = JSON.stringify([
    {
      id: recordId,
      kind: 'purchase',
      date: businessDate,
      supplier: `Synthetic-${recordId}`,
      currency: 'USD',
      exponent: '2',
      amountMinor: '1200',
      inventoryItemId: item.data,
    },
  ]);
  const input = {
    format: 'json',
    content,
    mapping,
    namespace: 'synthetic-procurement',
    sourceRights: true,
    ownPersonalization: false,
  };
  const requestId = randomUUID();
  const command = {
    action: 'authorize_file',
    organizationId: who.organizationId,
    requestId,
    uploaderId: who.userId,
    fileHash: hash(content),
    namespace: input.namespace,
    reference: 'Synthetic original operator file and source-use evidence only',
    expiresAt,
    originalOperatorFile: true,
  };
  return { input, command, requestId, recordId, itemId: item.data };
}
async function authorize(who: Operator, product: string, identity = randomUUID()) {
  await verifyBusiness(who, identity);
  const prepared = await file(who, product);
  expect(
    (await reviewer.sb.rpc('review_procurement_cohort_source_v1', { p_command: prepared.command }))
      .error,
  ).toBeNull();
  return prepared;
}
async function post(who: Operator, prepared: Awaited<ReturnType<typeof file>>) {
  const retained = await retainPurchaseFile(who.sb, service, who, {
    ...prepared.input,
    cohortAuthorizationId: prepared.requestId,
  });
  const result = await confirmRetainedPurchaseFile(who.sb, who, retained.fileId, {
    expectedHash: retained.hash,
    reviewed: true,
    decisions: [
      {
        recordId: prepared.recordId,
        distinctPurchase: true,
        linkClaimId: null,
        originalEventId: null,
        paymentTargetId: null,
      },
    ],
  });
  expect(result.state).toBe('complete');
  return retained;
}
async function optIn(who: Operator) {
  expect(
    (
      await who.sb.rpc('mutate_procurement_cohort_consent_v1', {
        p_command: {
          action: 'opt_in',
          expectedRevision: 0,
          policyVersion: 'procurement-cohort-local-v1',
          consent: true,
        },
      })
    ).error,
  ).toBeNull();
}
let productA: string, productB: string;
beforeAll(async () => {
  // Each run owns a distinct completed-quarter fixture; never replace or delete
  // a frozen release from another run to make its assertions pass.
  // Include accepted facts, not just releases: an interrupted run may have
  // committed purchases before it reached publication. Its evidence stays put.
  const occupied = sql(
    "select quarter from procurement_cohort.releases union select to_char(business_date,'YYYY')||'-Q'||extract(quarter from business_date)::text from public.spend_events where business_date is not null",
  ).split(/\r?\n/);
  for (let offset = 0; offset < 100; offset++) {
    const index = 2026 * 4 + 2 - offset;
    const candidate = `${Math.floor(index / 4)}-Q${(index % 4) + 1}`;
    if (!occupied.includes(candidate)) {
      quarter = candidate;
      businessDate = `${Math.floor(index / 4)}-${String((index % 4) * 3 + 1).padStart(2, '0')}-10`;
      break;
    }
  }
  if (occupied.includes(quarter)) throw Error('No isolated synthetic quarter remains');
  reviewer = await operator();
  owner = await operator();
  foreign = await operator();
  sql(
    `insert into procurement_cohort.reviewers(user_id,provisioned_by,authorization_reference,expires_at) values(${q(reviewer.userId)},'SYNTHETIC LOCAL TEST ADMIN','Synthetic capability fixture, no real reviewer assignment',clock_timestamp()+interval '2 hours')`,
  );
  const products = await service
    .from('canonical_items')
    .insert([
      {
        canonical_name: `Synthetic cohort A ${randomUUID()}`,
        vertical: 'other',
        category: 'other',
      },
      {
        canonical_name: `Synthetic cohort B ${randomUUID()}`,
        vertical: 'other',
        category: 'other',
      },
    ])
    .select('id');
  if (products.error || products.data.length !== 2) throw Error('Fixture product creation failed');
  productA = products.data[0]!.id;
  productB = products.data[1]!.id;
});
describe('prospective cohorts through actual source, human authorization and financial transactions', () => {
  it('denies ordinary owners, workers, self-review and private-table access', async () => {
    const p_command = {
      action: 'verify_business',
      organizationId: owner.organizationId,
      identityDigest: hash(randomUUID()),
      reference: 'Synthetic identity',
      expiresAt,
    };
    expect(
      (await owner.sb.rpc('review_procurement_cohort_source_v1', { p_command })).error?.code,
    ).toBe('42501');
    expect(
      (await service.rpc('review_procurement_cohort_source_v1', { p_command })).error?.code,
    ).toBe('42501');
    expect(
      (
        await reviewer.sb.rpc('review_procurement_cohort_source_v1', {
          p_command: { ...p_command, organizationId: reviewer.organizationId },
        })
      ).error?.code,
    ).toBe('42501');
    expect(
      sql(
        "select has_table_privilege('authenticated','procurement_cohort.reviewers','insert') or has_table_privilege('service_role','procurement_cohort.reviewers','insert')",
      ),
    ).toBe('f');
    expect(
      (await owner.sb.rpc('read_procurement_cohort_source_v1', { p_quarter: quarter })).error?.code,
    ).toBe('42501');
    expect((await owner.sb.auth.updateUser({ data: { cohort_reviewer: true } })).error).toBeNull();
    expect(
      (await owner.sb.rpc('review_procurement_cohort_source_v1', { p_command })).error?.code,
    ).toBe('42501');
  });
  it('binds a future original file, excludes old/cross-tenant/changed uploads and does not imply payment or stock', async () => {
    const prepared = await authorize(owner, productA);
    await expect(
      retainPurchaseFile(foreign.sb, service, foreign, {
        ...prepared.input,
        cohortAuthorizationId: prepared.requestId,
      }),
    ).rejects.toThrow();
    await expect(
      retainPurchaseFile(owner.sb, service, owner, {
        ...prepared.input,
        content: prepared.input.content + ' ',
        cohortAuthorizationId: prepared.requestId,
      }),
    ).rejects.toThrow();
    const saved = await post(owner, prepared);
    const again = await post(owner, prepared);
    expect(again.fileId).toBe(saved.fileId);
    const beforeConsent = await createCohortSource(service).withAuthorizedQuarter(
      quarter,
      async (b) => b,
    );
    expect(beforeConsent.organizations.some((o) => o.organizationId === owner.organizationId)).toBe(
      false,
    );
    await optIn(owner);
    const batch = await createCohortSource(service).withAuthorizedQuarter(quarter, async (b) => b);
    expect(
      batch.organizations.find((o) => o.organizationId === owner.organizationId)?.baskets[0]
        ?.productIds,
    ).toEqual([productA]);
    const facts = await owner.sb
      .from('purchase_facts_v1')
      .select('measure_kind,canonical_item_id,exact_quantity')
      .eq('organization_id', owner.organizationId);
    expect(facts.data).toEqual([
      { measure_kind: 'verified_purchase', canonical_item_id: productA, exact_quantity: null },
    ]);
    expect(
      (
        await owner.sb
          .from('inventory_items')
          .select('quantity_on_hand')
          .eq('id', prepared.itemId)
          .single()
      ).data?.quantity_on_hand,
    ).toBe(0);
    const old = await file(owner, productB);
    await retainPurchaseFile(owner.sb, service, owner, old.input);
    expect(
      (await reviewer.sb.rpc('review_procurement_cohort_source_v1', { p_command: old.command }))
        .error?.code,
    ).toBe('42501');
    expect((await service.rpc('import_purchase_record_v1', { p_input: {} })).error?.code).toBe(
      '42501',
    );
    expect(
      (
        await service.rpc('retain_purchase_file_v2', {
          p_input: prepared.input,
          p_authorization: prepared.requestId,
        })
      ).error?.code,
    ).toBe('42501');
    const priorV1 = await file(owner, productB);
    expect(
      (await reviewer.sb.rpc('review_procurement_cohort_source_v1', { p_command: priorV1.command }))
        .error,
    ).toBeNull();
    expect(
      (await owner.sb.rpc('retain_purchase_file_v1', { p_input: priorV1.input })).error,
    ).toBeNull();
    expect(
      (
        await owner.sb.rpc('retain_purchase_file_v2', {
          p_input: priorV1.input,
          p_authorization: priorV1.requestId,
        })
      ).error?.code,
    ).toBe('42501');
  });
  it('rebuilds from eligible independent businesses and serializes real withdrawal against publication', async () => {
    const peers: Operator[] = [];
    const relatedBusiness = randomUUID();
    for (let i = 0; i < 22; i++) {
      const peer = await operator();
      peers.push(peer);
      await post(
        peer,
        await authorize(peer, i < 11 ? productA : productB, i < 2 ? relatedBusiness : randomUUID()),
      );
      await optIn(peer);
    }
    const source = createCohortSource(service);
    const actual = await source.withAuthorizedQuarter(quarter, async (b) => b);
    expect(actual.organizations).toHaveLength(23);
    expect(new Set(actual.organizations.map((o) => o.independentBusinessId)).size).toBe(22);
    const result = await rebuildCohort(service, source, quarter, () => new Date());
    expect(result.releaseIds).toHaveLength(1);
    const releaseId = result.releaseIds[0]!;
    const read = await service.rpc('read_procurement_cohort_v1', {
      p_release_id: releaseId,
      p_organization_id: owner.organizationId,
    });
    expect(read.error).toBeNull();
    expect(read.data).not.toBeNull();
    expect(read.data).not.toHaveProperty('participants');
    const batch = cohortBatchSchema.parse(
      (await service.rpc('read_procurement_cohort_source_v1', { p_quarter: quarter })).data,
    );
    const release = buildCohort(batch, new Date().toISOString());
    const epoch = String((await service.rpc('procurement_cohort_epoch_v1')).data);
    const fabricated = structuredClone(release);
    fabricated.segments[0]!.items[0]!.productIds = [randomUUID()];
    expect(
      (
        await service.rpc('publish_procurement_cohort_v1', {
          p_expected_epoch: epoch,
          p_release: fabricated as Json,
        })
      ).error?.code,
    ).toBe('42501');
    const withdraw = peers[0]!;
    // Two actual concurrent DB transactions; either serialization order must
    // end withdrawn and unavailable. No mock source or authorization function.
    const [published, withdrawn] = await Promise.all([
      service.rpc('publish_procurement_cohort_v1', {
        p_expected_epoch: epoch,
        p_release: release as Json,
      }),
      withdraw.sb.rpc('mutate_procurement_cohort_consent_v1', {
        p_command: { action: 'withdraw' },
      }),
    ]);
    expect(withdrawn.error).toBeNull();
    if (published.error) expect(published.error.code).toBe('PT409');
    expect(
      (
        await service.rpc('read_procurement_cohort_v1', {
          p_release_id: releaseId,
          p_organization_id: owner.organizationId,
        })
      ).data,
    ).toBeNull();
    // Laundering a new epoch onto the stale source snapshot must also fail.
    const currentEpoch = String((await service.rpc('procurement_cohort_epoch_v1')).data);
    expect(
      (
        await service.rpc('publish_procurement_cohort_v1', {
          p_expected_epoch: currentEpoch,
          p_release: release as Json,
        })
      ).error?.code,
    ).toBe('PT409');
    expect(
      (await source.withAuthorizedQuarter(quarter, async (b) => b)).organizations.some(
        (o) => o.organizationId === withdraw.organizationId,
      ),
    ).toBe(false);
  }, 120_000);
  it('fails closed after reviewer revocation without deleting financial facts', async () => {
    sql(
      `update procurement_cohort.reviewers set revoked_at=clock_timestamp() where user_id=${q(reviewer.userId)}`,
    );
    const batch = await createCohortSource(service).withAuthorizedQuarter(quarter, async (b) => b);
    expect(batch.organizations).toHaveLength(0);
    expect(
      (
        await owner.sb
          .from('purchase_facts_v1')
          .select('id')
          .eq('organization_id', owner.organizationId)
      ).data,
    ).toHaveLength(1);
    expect(
      (
        await reviewer.sb.rpc('review_procurement_cohort_source_v1', {
          p_command: {
            action: 'verify_business',
            organizationId: owner.organizationId,
            identityDigest: hash(randomUUID()),
            reference: 'Synthetic identity',
            expiresAt,
          },
        })
      ).error?.code,
    ).toBe('42501');
  });
});
