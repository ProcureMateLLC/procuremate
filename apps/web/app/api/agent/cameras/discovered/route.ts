import { isCameraOwnerOnline } from '@/lib/cameras/owner-availability';
import { type NextRequest } from 'next/server';
import type { Json } from '@procuremate/shared-types/database.types';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { discoveredSchema } from '@/lib/agent/schemas';
import { ok, fail, fromError } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { normalizeCameraMac } from '@/lib/camera/identity';
import { LAST_REPORTED_AT_KEY } from '@/lib/cameras/device-info';
import { logger } from '@/lib/logger';
import { readBoundedJson } from '@/lib/api/read-bounded-body';

export const dynamic = 'force-dynamic';
const MAX_DISCOVERY_BODY_BYTES = 512 * 1024;
interface DiscoveryConflict {
  ip_address: string;
  mac_address: string | null;
  owned_by_online_helper: true;
}

interface ExistingCamera {
  id: string;
  mac_address: string | null;
  ip_address: string | null;
  device_info: Json | null;
}

function asDeviceInfo(value: Json | null): Record<string, Json | undefined> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function trimmedOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (trimmed === '') return null;
  return trimmed ?? null;
}

function agentIdentity(row: ExistingCamera): string | null {
  const value = asDeviceInfo(row.device_info).agent_identity;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function identityPrecedence(identity: string): number {
  const index = ['cloud:', 'mac:', 'onvif:', 'ip:'].findIndex((prefix) =>
    identity.startsWith(prefix),
  );
  return index === -1 ? 4 : index;
}

function preferredIdentity(existing: ExistingCamera, observed: string | null): string | null {
  const current = agentIdentity(existing);
  if (!current) return observed;
  if (!observed) return current;
  if (current === observed) return current;
  return identityPrecedence(observed) <= identityPrecedence(current) ? observed : current;
}

function strongIdentityFamily(identity: string | null): string | null {
  if (!identity) return null;
  return ['cloud:', 'mac:', 'onvif:'].find((prefix) => identity.startsWith(prefix)) ?? null;
}

function strongIdentityConflicts(
  existing: ExistingCamera,
  observedIdentity: string | null,
  observedMac: string | null,
  observedEpr?: string | null,
): boolean {
  const currentEpr = asDeviceInfo(existing.device_info).onvif_epr;
  if (typeof currentEpr === 'string' && observedEpr && currentEpr !== observedEpr) return true;
  const currentIdentity = agentIdentity(existing);
  const currentFamily = strongIdentityFamily(currentIdentity);
  const observedFamily = strongIdentityFamily(observedIdentity);
  if (
    currentIdentity &&
    observedIdentity &&
    currentFamily &&
    currentFamily === observedFamily &&
    currentIdentity !== observedIdentity
  ) {
    return true;
  }
  const currentMac = normalizeCameraMac(existing.mac_address);
  return Boolean(currentMac && observedMac && currentMac !== observedMac);
}

function addToIndexes(
  row: ExistingCamera,
  identityIndex: Map<string, ExistingCamera | null>,
  macIndex: Map<string, ExistingCamera | null>,
  ipIndex: Map<string, ExistingCamera | null>,
) {
  const identity = agentIdentity(row);
  const mac = normalizeCameraMac(row.mac_address);
  const ip = row.ip_address?.trim();
  for (const [index, key] of [
    [identityIndex, identity],
    [macIndex, mac],
    [ipIndex, ip],
  ] as const) {
    if (key) index.set(key, !index.has(key) || index.get(key)?.id === row.id ? row : null);
  }
}

function removeFromIndexes(
  row: ExistingCamera,
  identityIndex: Map<string, ExistingCamera | null>,
  macIndex: Map<string, ExistingCamera | null>,
  ipIndex: Map<string, ExistingCamera | null>,
) {
  const entries = [
    [identityIndex, agentIdentity(row)],
    [macIndex, normalizeCameraMac(row.mac_address)],
    [ipIndex, row.ip_address?.trim() ?? null],
  ] as const;
  for (const [index, key] of entries) {
    if (key && index.get(key)?.id === row.id) index.delete(key);
  }
}

export async function POST(req: NextRequest) {
  let agent: Awaited<ReturnType<typeof authenticateAgent>>;
  try {
    agent = await authenticateAgent(req);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('agent authentication lookup failed', { route: 'cameras-discovered', error });
    return fail('Agent authentication is temporarily unavailable.', 503, 'agent_auth_unavailable');
  }
  if (!agent) return fail('Unauthorized', 401);
  const limited = await checkRateLimit(rateLimiters.webhook, agent.agentId);
  if (limited) return limited;
  try {
    const body = discoveredSchema.parse(await readBoundedJson(req, MAX_DISCOVERY_BODY_BYTES));
    // Server time, so rows reported by older runtimes are stamped too. The hub
    // hides a discovery nobody has reported for a while (buildCameraHub).
    const reportedAt = new Date().toISOString();
    const sb = createServiceRoleClient();
    const { data: currentRows, error: loadError } = await sb
      .from('cameras')
      .select('id, mac_address, ip_address, device_info')
      .eq('organization_id', agent.organizationId)
      .eq('agent_ref', agent.agentId);
    if (loadError) throw loadError;

    const identityIndex = new Map<string, ExistingCamera | null>();
    const macIndex = new Map<string, ExistingCamera | null>();
    const ipIndex = new Map<string, ExistingCamera | null>();
    for (const row of (currentRows ?? []) as ExistingCamera[]) {
      if (asDeviceInfo(row.device_info).reassociated_to) continue;
      addToIndexes(row, identityIndex, macIndex, ipIndex);
    }

    let upserted = 0;
    let skipped = 0;
    let adopted = 0;
    const conflicts: DiscoveryConflict[] = [];
    for (const c of body.cameras) {
      const identity = trimmedOrNull(c.agent_identity);
      const mac = normalizeCameraMac(c.mac_address);
      const ip = trimmedOrNull(c.ip_address);
      const identityMatch = identity ? identityIndex.get(identity) : undefined;
      const macMatch = mac ? macIndex.get(mac) : undefined;
      const ipMatch = ip ? ipIndex.get(ip) : undefined;
      if (
        identityMatch === null ||
        macMatch === null ||
        ipMatch === null ||
        (identityMatch && macMatch && identityMatch.id !== macMatch.id) ||
        (identityMatch && strongIdentityConflicts(identityMatch, identity, mac, c.onvif_epr)) ||
        (macMatch && strongIdentityConflicts(macMatch, identity, mac, c.onvif_epr))
      ) {
        skipped += 1;
        continue;
      }
      const existing =
        identityMatch ??
        macMatch ??
        (ipMatch &&
        !normalizeCameraMac(ipMatch.mac_address) &&
        !strongIdentityFamily(agentIdentity(ipMatch)) &&
        !mac &&
        !strongIdentityFamily(identity)
          ? ipMatch
          : undefined);
      const proposedLabel = [c.brand, c.model].filter(Boolean).join(' ');
      const label = proposedLabel ? proposedLabel : 'Camera';
      const observedDiscoveryFields = {
        ...(trimmedOrNull(c.brand) ? { brand: trimmedOrNull(c.brand) } : {}),
        ...(trimmedOrNull(c.model) ? { model: trimmedOrNull(c.model) } : {}),
        ...(ip ? { ip_address: ip } : {}),
        ...(trimmedOrNull(c.onvif_service_url)
          ? { onvif_service_url: trimmedOrNull(c.onvif_service_url) }
          : {}),
        agent_ref: agent.agentId,
        ...(c.source ? { source: c.source } : {}),
        ...(mac ? { mac_address: mac } : {}),
      };

      if (existing) {
        let current = existing;
        let savedDeviceInfo: ExistingCamera['device_info'] = existing.device_info;
        let saved = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (strongIdentityConflicts(current, identity, mac, c.onvif_epr)) break;
          const currentIdentity = agentIdentity(current);
          const currentMac = normalizeCameraMac(current.mac_address);
          const hasStrongIdentity =
            Boolean(currentMac) ||
            Boolean(mac) ||
            Boolean(strongIdentityFamily(currentIdentity)) ||
            Boolean(strongIdentityFamily(identity));
          if (
            hasStrongIdentity
              ? !(mac && currentMac === mac) &&
                !(strongIdentityFamily(identity) && currentIdentity === identity)
              : current.ip_address !== ip
          )
            break;
          const canonicalIdentity = preferredIdentity(current, identity);
          const mergedDeviceInfo = {
            ...asDeviceInfo(current.device_info),
            ...(c.onvif_epr ? { onvif_epr: c.onvif_epr } : {}),
            ...(canonicalIdentity ? { agent_identity: canonicalIdentity } : {}),
            [LAST_REPORTED_AT_KEY]: reportedAt,
          };
          const updatePayload = { ...observedDiscoveryFields, device_info: mergedDeviceInfo };
          const guardedUpdate = sb
            .from('cameras')
            .update(updatePayload)
            .eq('id', current.id)
            .eq('organization_id', agent.organizationId)
            .eq('agent_ref', agent.agentId);
          for (const field of ['mac_address', 'ip_address'] as const) {
            if (current[field] === null) guardedUpdate.is(field, null);
            else guardedUpdate.eq(field, current[field]);
          }
          const compare =
            current.device_info === null
              ? guardedUpdate.is('device_info', null)
              : guardedUpdate.filter('device_info', 'eq', JSON.stringify(current.device_info));
          const { data: updated, error: updateError } = await compare.select('id').maybeSingle();
          if (updateError) break;
          if (updated) {
            saved = true;
            savedDeviceInfo = mergedDeviceInfo;
            break;
          }

          // A browser dismissal/restore may have changed device_info since the
          // scoped load. Rebase discovery metadata on the fresh object before retrying.
          const { data: fresh, error: freshError } = await sb
            .from('cameras')
            .select('id, mac_address, ip_address, device_info')
            .eq('id', current.id)
            .eq('organization_id', agent.organizationId)
            .eq('agent_ref', agent.agentId)
            .maybeSingle();
          if (freshError || !fresh || asDeviceInfo(fresh.device_info).reassociated_to) break;
          current = fresh;
        }
        if (!saved) {
          skipped += 1;
          continue;
        }

        removeFromIndexes(existing, identityIndex, macIndex, ipIndex);
        existing.mac_address = mac ?? current.mac_address;
        existing.ip_address = ip ?? current.ip_address;
        existing.device_info = savedDeviceInfo;
        addToIndexes(existing, identityIndex, macIndex, ipIndex);
        upserted += 1;
        continue;
      }

      const { error: insertError } = await sb.from('cameras').insert({
        organization_id: agent.organizationId,
        connection_type: 'rtsp',
        status: 'discovered',
        discovery_method: c.discovery_method ?? 'onvif',
        label,
        brand: c.brand ?? null,
        model: c.model ?? null,
        mac_address: mac,
        ip_address: ip,
        onvif_service_url: c.onvif_service_url ?? null,
        device_info: {
          ...(c.onvif_epr ? { onvif_epr: c.onvif_epr } : {}),
          ...(identity ? { agent_identity: identity } : {}),
          [LAST_REPORTED_AT_KEY]: reportedAt,
        },
        agent_ref: agent.agentId,
        source: c.source ?? 'camera',
        needs_credentials: true,
      });
      if (!insertError) {
        upserted += 1;
        continue;
      }

      if (insertError.code === '23505' && ip) {
        // A same-agent insert race is retried on the next discovery, when its
        // full identity can be compared. Never overwrite the winner by IP alone.

        // The row that won the unique (org, IP) slot may belong to another
        // Camera Helper in this org — e.g. a fresh install on a new machine
        // rediscovering cameras a dead first install still owns. If that
        // owner is revoked, adopt a matching stable identity by re-linking
        // agent_ref only. Heartbeat expiry alone cannot authorize takeover:
        // the old Helper may recover between this read and the update. That
        // case requires an atomic reassociation transaction (PM-562).
        // An actively heartbeating owner keeps the row; report the
        // conflict so the Helper can explain "managed by another Camera
        // Helper" instead of silently skipping forever.
        const { data: conflictRow, error: conflictError } = await sb
          .from('cameras')
          .select('id, mac_address, ip_address, device_info, agent_ref')
          .eq('organization_id', agent.organizationId)
          .eq('ip_address', ip)
          .maybeSingle();
        if (!conflictError && conflictRow?.agent_ref && conflictRow.agent_ref !== agent.agentId) {
          const { data: owner, error: ownerError } = await sb
            .from('agents')
            .select('status, last_heartbeat_at')
            .eq('id', conflictRow.agent_ref)
            .maybeSingle();
          if (!ownerError) {
            const ownerOnline = isCameraOwnerOnline(owner);
            if (ownerOnline) {
              conflicts.push({
                ip_address: ip,
                mac_address: conflictRow.mac_address ?? mac,
                owned_by_online_helper: true,
              });
            } else if (
              owner?.status === 'revoked' &&
              !strongIdentityConflicts(conflictRow, identity, mac, c.onvif_epr) &&
              ((mac && normalizeCameraMac(conflictRow.mac_address) === mac) ||
                (strongIdentityFamily(identity) && agentIdentity(conflictRow) === identity))
            ) {
              // Compare-and-set on the previous owner so two adopting Helpers
              // racing each other cannot both claim the row.
              const adoptUpdate = sb
                .from('cameras')
                .update({ agent_ref: agent.agentId })
                .eq('id', conflictRow.id)
                .eq('organization_id', agent.organizationId)
                .eq('agent_ref', conflictRow.agent_ref);
              for (const field of ['mac_address', 'ip_address'] as const) {
                if (conflictRow[field] == null) adoptUpdate.is(field, null);
                else adoptUpdate.eq(field, conflictRow[field]);
              }
              const compare =
                conflictRow.device_info == null
                  ? adoptUpdate.is('device_info', null)
                  : adoptUpdate.filter(
                      'device_info',
                      'eq',
                      JSON.stringify(conflictRow.device_info),
                    );
              const { data: adoptedRow, error: adoptError } = await compare
                .select('id')
                .maybeSingle();
              if (!adoptError && adoptedRow) {
                adopted += 1;
                continue;
              }
            }
          }
        }
      }

      skipped += 1;
    }
    return ok({ upserted, skipped, adopted, conflicts });
  } catch (e) {
    return fromError(e);
  }
}
