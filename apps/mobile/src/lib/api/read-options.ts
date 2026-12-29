import type { ApiClient } from './client';

export type MobileReadOptions = Readonly<{
  client?: Pick<ApiClient, 'get'>;
  signal?: AbortSignal;
}>;
