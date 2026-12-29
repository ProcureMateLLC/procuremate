import { describe, expect, it } from 'vitest';
import { MONITORING_NOTICE_VERSION } from '../notice';
import { readSignageAcknowledgment, SIGNAGE_ACK_KEY, SIGNAGE_ACK_VERSION_KEY } from '../read';

type Call = [string, ...unknown[]];

/** `org_settings` answering the given rows (or an error), recording the query. */
function client(answer: { data?: { key: string; value: unknown }[]; error?: { message: string } }) {
  const calls: Call[] = [];
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in']) {
    builder[method] = (...args: unknown[]) => {
      calls.push([method, ...args]);
      return builder;
    };
  }
  builder.then = (resolve: (value: unknown) => unknown) =>
    resolve({ data: answer.data ?? null, error: answer.error ?? null });
  const sb = {
    from: (table: string) => {
      calls.push(['from', table]);
      return builder;
    },
  } as unknown as Parameters<typeof readSignageAcknowledgment>[0];
  return { sb, calls };
}

const at = { key: SIGNAGE_ACK_KEY, value: '2026-10-01T12:00:00.000Z' };

describe('readSignageAcknowledgment (PM-641)', () => {
  it('reads both keys for this workspace in one query', async () => {
    const { sb, calls } = client({ data: [] });
    await readSignageAcknowledgment(sb, 'org-1');
    expect(calls).toContainEqual(['from', 'org_settings']);
    expect(calls).toContainEqual(['eq', 'organization_id', 'org-1']);
    expect(calls).toContainEqual(['in', 'key', [SIGNAGE_ACK_KEY, SIGNAGE_ACK_VERSION_KEY]]);
  });

  it('counts a timestamp with no version as acknowledged, but not the current notice', async () => {
    expect(await readSignageAcknowledgment(client({ data: [at] }).sb, 'org-1')).toEqual({
      acknowledged: true,
      current: false,
    });
  });

  it('is current only when the recorded version is this notice', async () => {
    const current = { key: SIGNAGE_ACK_VERSION_KEY, value: MONITORING_NOTICE_VERSION };
    expect(await readSignageAcknowledgment(client({ data: [at, current] }).sb, 'org-1')).toEqual({
      acknowledged: true,
      current: true,
    });
    const older = { key: SIGNAGE_ACK_VERSION_KEY, value: '2026-06-29' };
    expect(await readSignageAcknowledgment(client({ data: [at, older] }).sb, 'org-1')).toEqual({
      acknowledged: true,
      current: false,
    });
  });

  it('is neither when nothing was acknowledged, or the read failed', async () => {
    expect(await readSignageAcknowledgment(client({ data: [] }).sb, 'org-1')).toEqual({
      acknowledged: false,
      current: false,
    });
    expect(
      await readSignageAcknowledgment(client({ error: { message: 'boom' } }).sb, 'org-1'),
    ).toEqual({ acknowledged: false, current: false });
  });
});
