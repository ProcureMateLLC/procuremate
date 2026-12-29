import 'server-only';

export class ProviderJsonError extends Error {
  constructor(readonly code: 'invalid_response' | 'unavailable' | 'limit') {
    super(code);
  }
}

/** Node24 JSON source context preserves integer/decimal wire values before rounding. */
export function parseProviderJson(text: string): unknown {
  try {
    const result: unknown = JSON.parse(
      text,
      (_key: string, value: unknown, context?: { source: string }) => {
        if (typeof value !== 'number') return value;
        if (!context?.source) throw new ProviderJsonError('invalid_response');
        return context.source;
      },
    );
    return result;
  } catch {
    throw new ProviderJsonError('invalid_response');
  }
}
export async function readProviderJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderJsonError('invalid_response');
  let size = 0;
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 1048576) {
        await reader.cancel();
        throw new ProviderJsonError('limit');
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return parseProviderJson(text);
  } catch (error) {
    if (error instanceof ProviderJsonError) throw error;
    throw new ProviderJsonError('unavailable');
  } finally {
    reader.releaseLock();
  }
}
