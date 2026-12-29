import type { MobileProductQueryScope } from '../query/query-key';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isCaptureUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function assertCaptureScope(scope: MobileProductQueryScope): void {
  if (!isCaptureUuid(scope.userId) || !isCaptureUuid(scope.organizationId)) {
    throw new Error('Capture scope is invalid');
  }
}

export function assertCaptureId(value: string): void {
  if (!isCaptureUuid(value)) throw new Error('Capture file identity is invalid');
}
