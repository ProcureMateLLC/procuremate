/**
 * Editing a vendor — the Argus action behind PATCH /api/vendors/[id]. The write
 * itself is `lib/vendor-universe/update-vendor.ts`, which the route calls too,
 * so neither surface can drift about which columns a patch may touch. Gated on
 * `vendor.manage`, exactly as the route is, and as `add-vendor` /
 * `remove-vendor` already are.
 *
 * The card shows the current value beside the new one for every field it
 * changes: a bare "new value" row hides what it replaces, and this is the one
 * action whose whole point is the replacement. That is also why it declares no
 * editable number — an editable field would show only the new figure, with the
 * value it overwrites nowhere on the card.
 */
import { z } from 'zod';
import { ToolError } from '@/lib/chat/sanitize';
import { pluralizeUnit } from '@/lib/inventory/units';
import {
  loadVendorForEdit,
  updateVendorRow,
  vendorPatchSchema,
  VendorUpdateError,
  VendorUpdateFault,
  type VendorEditRow,
} from '@/lib/vendor-universe/update-vendor';
import type { ActionContext, ActionDefinition } from './index';
import { refusalToToolError } from './refusal';

/** The columns this action offers, in the order the card lists them. */
const EDITABLE = [
  'name',
  'website',
  'contact_email',
  'notes',
  'tier',
  'default_lead_days',
  'verify_before_ordering',
] as const;
type EditableKey = (typeof EDITABLE)[number];

const LABEL: Record<EditableKey, string> = {
  name: 'Name',
  website: 'Website',
  contact_email: 'Contact email',
  notes: 'Note',
  tier: 'Tier',
  default_lead_days: 'Lead time',
  verify_before_ordering: 'Verify before ordering',
};

/** A patch restricted to those columns — the route's own field rules, narrowed. */
const patchFields = vendorPatchSchema.pick({
  name: true,
  website: true,
  contact_email: true,
  notes: true,
  tier: true,
  default_lead_days: true,
  verify_before_ordering: true,
});
type PatchFields = z.infer<typeof patchFields>;

/** Either side of the before/after: a whole row, or the fields being written. */
type FieldSource = Partial<Pick<VendorEditRow, EditableKey>>;

const NOT_SET = 'not set';
const NOT_FOUND = 'No vendor with that id — ground the vendorId with list-vendors first.';
const NAME_A_FIELD =
  'Name what to change — the name, website, contact email, note, tier, lead time, or the verify-first flag.';

function tierText(tier: number | null): string {
  if (tier === null) return NOT_SET;
  const kind =
    tier === 1
      ? 'national distributor'
      : tier === 2
        ? 'regional or specialist'
        : tier === 3
          ? 'marketplace'
          : null;
  return kind === null ? String(tier) : `${tier} (${kind})`;
}

/** A note can run to 2000 characters; the card shows enough to recognise it. */
function short(text: string): string {
  return text.length <= 60 ? text : `${text.slice(0, 59)}…`;
}

function fieldText(key: EditableKey, source: FieldSource): string {
  switch (key) {
    case 'name':
      return source.name ?? NOT_SET;
    case 'website':
      return source.website ?? NOT_SET;
    case 'contact_email':
      return source.contact_email ?? NOT_SET;
    case 'notes':
      return source.notes == null ? NOT_SET : short(source.notes);
    case 'tier':
      return tierText(source.tier ?? null);
    case 'default_lead_days':
      return source.default_lead_days === undefined
        ? NOT_SET
        : `${source.default_lead_days} ${pluralizeUnit('day', source.default_lead_days)}`;
    case 'verify_before_ordering':
      return source.verify_before_ordering === undefined
        ? NOT_SET
        : source.verify_before_ordering
          ? 'on'
          : 'off';
  }
}

interface FieldChange {
  key: EditableKey;
  label: string;
  from: string;
  to: string;
}

/** The fields `next` really moves — asked-for values equal to the stored one are not changes. */
function changedFields(before: VendorEditRow, next: FieldSource): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const key of EDITABLE) {
    const value = next[key];
    if (value === undefined || value === before[key]) continue;
    changes.push({
      key,
      label: LABEL[key],
      from: fieldText(key, before),
      to: fieldText(key, next),
    });
  }
  return changes;
}

const editVendorInput = z.object({
  vendorId: z.string().uuid().describe('From list-vendors.'),
  name: z.string().trim().min(1).max(120).optional().describe('A new name for the vendor.'),
  website: z
    .string()
    .url()
    .nullable()
    .optional()
    .describe('Its website as a full URL, or null to clear it.'),
  contactEmail: z
    .string()
    .email()
    .nullable()
    .optional()
    .describe('The ordering contact address, or null to clear it.'),
  notes: z
    .string()
    .trim()
    .max(2000)
    .nullable()
    .optional()
    .describe('A note about the vendor — replaces the existing one; null clears it.'),
  // An int with bounds rather than the route's union of literals, and an enum
  // rather than a boolean: the tool-to-JSON-schema shim renders both a union
  // and a boolean as an untyped {}, losing the types that matter here.
  tier: z
    .number()
    .int()
    .min(1)
    .max(3)
    .nullable()
    .optional()
    .describe(
      '1 = national distributor, 2 = regional or specialist, 3 = marketplace; null to unclassify.',
    ),
  leadDays: z
    .number()
    .int()
    .min(0)
    .max(90)
    .optional()
    .describe('Typical days from placing an order to delivery.'),
  verifyBeforeOrdering: z
    .enum(['on', 'off'])
    .optional()
    .describe('The “verify first” warning shown beside this vendor’s quotes.'),
});
type EditVendorInput = z.infer<typeof editVendorInput>;

const editVendorPayload = z.object({
  vendorId: z.string().uuid(),
  patch: patchFields,
});
type EditVendorPayload = z.infer<typeof editVendorPayload>;

/** The fields the model named, under the column names the seam writes. */
function askedFields(input: EditVendorInput): FieldSource {
  const asked: FieldSource = {};
  if (input.name !== undefined) asked.name = input.name;
  if (input.website !== undefined) asked.website = input.website;
  if (input.contactEmail !== undefined) asked.contact_email = input.contactEmail;
  // A note of only whitespace means "clear it", not "store a blank".
  if (input.notes !== undefined) {
    const note = input.notes?.trim() ?? '';
    asked.notes = note === '' ? null : note;
  }
  if (input.tier !== undefined) asked.tier = input.tier;
  if (input.leadDays !== undefined) asked.default_lead_days = input.leadDays;
  if (input.verifyBeforeOrdering !== undefined) {
    asked.verify_before_ordering = input.verifyBeforeOrdering === 'on';
  }
  return asked;
}

/**
 * `vendors` is unique on (organization_id, name), and the route answers that
 * clash with a 500 — so the refusal is raised here, in the model's own turn,
 * with the reason. The `ilike` narrows; the exact compare decides, because a
 * name containing % or _ would otherwise match rows it has nothing to do with.
 */
async function assertNameFree(ctx: ActionContext, vendorId: string, name: string): Promise<void> {
  const { data, error } = await ctx.sb
    .from('vendors')
    .select('id, name')
    .eq('organization_id', ctx.session.organizationId)
    .ilike('name', name);
  if (error) throw new Error(error.message);
  const clash = (data ?? []).find(
    (row) => row.id !== vendorId && row.name.toLowerCase() === name.toLowerCase(),
  );
  if (clash) throw new ToolError('invalid input', `${clash.name} is already in your vendor list`);
}

const VERIFY_ON =
  'Marks this vendor “verify first”: its quotes warn to check the seller before an order goes out.';
const VERIFY_OFF =
  'Clears the “verify first” warning: nothing will prompt anyone to check this seller before ordering from them again.';
// classifyNewVendors only looks at vendors with no tier, so only those can have
// the flag put back by the savings sweep.
const UNTIERED =
  ' It has no tier, so the next savings sweep may classify it and turn the warning back on.';
const RENAMED =
  'Its prices, orders and recommendations follow the vendor, not the name; an invoice that still prints the old name adds a separate vendor.';

function consequenceFor(vendor: VendorEditRow, patch: PatchFields): string | undefined {
  const parts: string[] = [];
  if (patch.verify_before_ordering === true) parts.push(VERIFY_ON);
  if (patch.verify_before_ordering === false) {
    const tier = patch.tier === undefined ? vendor.tier : patch.tier;
    parts.push(tier === null ? VERIFY_OFF + UNTIERED : VERIFY_OFF);
  }
  if (patch.name !== undefined) parts.push(RENAMED);
  return parts.length === 0 ? undefined : parts.join(' ');
}

/** `${label} is now …`, or `${label} is cleared` when the new value is nothing. */
function phrase(change: FieldChange): string {
  const label = change.label.toLowerCase();
  return change.to === NOT_SET ? `${label} is cleared` : `${label} is now ${change.to}`;
}

/**
 * The seam's typed failures as receipt sentences. It raises no prefixed
 * refusal of its own — the write is a plain org-scoped UPDATE, not a guarded
 * RPC — so only the database's own codes are read here; anything else goes
 * through the house mapper untouched.
 */
function writeRefusal(err: unknown, patch: PatchFields): unknown {
  if (err instanceof VendorUpdateError) return new ToolError('invalid input', err.message);
  if (err instanceof VendorUpdateFault) {
    const code = (err.dbError as { code?: unknown } | null)?.code;
    if (code === '23505') {
      return new ToolError(
        'invalid input',
        `${patch.name ?? 'That name'} is already in your vendor list`,
      );
    }
    // `.single()` matched no row: the vendor left between the read and the write.
    if (code === 'PGRST116') return new ToolError('not found', NOT_FOUND);
  }
  return refusalToToolError(err);
}

export const editVendor: ActionDefinition<EditVendorInput, EditVendorPayload> = {
  kind: 'vendor.edit',
  tool: {
    name: 'edit-vendor',
    capability: 'vendor.manage',
    description:
      'Change a vendor’s details: its name, website, contact email, note, tier (1 = national distributor, 2 = regional or specialist, 3 = marketplace), lead time in days, or the “verify first” warning. Ground the vendorId with list-vendors first, and pass only the fields that change — null clears the website, contact email, note or tier. Refuses a rename onto a name already in the list, and a field that already holds the asked value. Owners and managers only. Stages a card showing each field’s current value beside the new one, which the user confirms; does not change prices, orders, or which vendor an item is bought from.',
    inputSchema: editVendorInput,
  },
  payloadSchema: editVendorPayload,

  async build(ctx, input) {
    const vendor = await loadVendorForEdit(ctx.sb, ctx.session.organizationId, input.vendorId);
    if (!vendor) throw new ToolError('not found', NOT_FOUND);
    const asked = askedFields(input);
    if (Object.keys(asked).length === 0) throw new ToolError('invalid input', NAME_A_FIELD);
    const changes = changedFields(vendor, asked);
    if (changes.length === 0) {
      throw new ToolError('invalid input', `${vendor.name} already has those values`);
    }
    if (asked.name !== undefined && asked.name !== vendor.name) {
      await assertNameFree(ctx, vendor.id, asked.name);
    }
    // Re-parsed rather than cast: the payload the card persists is exactly what
    // the seam will be handed, already checked against the route's field rules.
    const patch = patchFields.parse(
      Object.fromEntries(changes.map((change) => [change.key, asked[change.key]])),
    );
    const consequence = consequenceFor(vendor, patch);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'vendor.edit',
        display: {
          title: `Edit ${vendor.name}`,
          rows: changes.map((change) => ({
            label: change.label,
            value: `${change.from} → ${change.to}`,
          })),
          ...(consequence ? { consequence } : {}),
        },
        payload: { vendorId: vendor.id, patch },
      },
    };
  },

  async confirm(ctx, { vendorId, patch }) {
    // Read fresh rather than carried in the payload: the receipt compares
    // against the vendor as it is now, and an id that is not this org's stops
    // here, before the write.
    const orgId = ctx.session.organizationId;
    const before = await loadVendorForEdit(ctx.sb, orgId, vendorId);
    if (!before) throw new ToolError('not found', NOT_FOUND);
    let after: VendorEditRow;
    try {
      after = await updateVendorRow(ctx.sb, orgId, vendorId, patch);
    } catch (err) {
      throw writeRefusal(err, patch);
    }
    // The receipt reports the stored row against the one read a moment ago —
    // what the database actually holds now, never what the card asked for.
    const changes = changedFields(before, after);
    if (changes.length === 0) {
      return `✓ ${before.name} already had those values — nothing changed.`;
    }
    return `✓ Updated ${before.name} — ${changes.map(phrase).join(', ')}.`;
  },
};
