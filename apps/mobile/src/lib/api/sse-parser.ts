export type SseParserErrorCode = 'malformed_json' | 'stream_interrupted' | 'truncated_frame';

export class SseParserError extends Error {
  readonly code: SseParserErrorCode;

  constructor(code: SseParserErrorCode) {
    super(messageForCode(code));
    this.name = 'SseParserError';
    this.code = code;
  }
}

export class SseParserAbortError extends Error {
  readonly code = 'aborted' as const;

  constructor() {
    super('The event stream was cancelled');
    this.name = 'AbortError';
  }
}

export type SseParserOptions = Readonly<{
  signal?: AbortSignal;
}>;

/**
 * Incrementally parses JSON values from SSE `data` fields. Event-shape validation
 * stays injected so this transport primitive is independent of any one wire contract.
 */
export async function* parseSseJsonStream<T>(
  stream: ReadableStream<Uint8Array>,
  parse: (value: unknown) => T,
  options: SseParserOptions = {},
): AsyncGenerator<T> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const cancellation = createCancellation(options.signal);
  let buffer = '';
  let dataLines: string[] = [];
  let completed = false;

  const consumeAvailableLines = (final: boolean): T[] => {
    const events: T[] = [];
    let cursor = 0;

    while (cursor < buffer.length) {
      const newline = findNewline(buffer, cursor);
      if (newline === null) break;
      if (!final && newline.index === buffer.length - 1 && buffer[newline.index] === '\r') {
        break;
      }

      const line = buffer.slice(cursor, newline.index);
      cursor = newline.index + newline.length;

      if (line === '') {
        if (dataLines.length === 0) continue;
        const rawData = dataLines.join('\n');
        dataLines = [];
        let value: unknown;
        try {
          value = JSON.parse(rawData) as unknown;
        } catch {
          throw new SseParserError('malformed_json');
        }
        events.push(parse(value));
        continue;
      }

      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') dataLines.push(value);
    }

    buffer = buffer.slice(cursor);
    if (final && (buffer.length > 0 || dataLines.length > 0)) {
      throw new SseParserError('truncated_frame');
    }
    return events;
  };

  try {
    while (true) {
      cancellation.throwIfAborted();
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await cancellation.race(reader.read());
      } catch {
        cancellation.throwIfAborted();
        throw new SseParserError('stream_interrupted');
      }
      cancellation.throwIfAborted();
      if (result.done) break;

      buffer += decoder.decode(result.value, { stream: true });
      for (const event of consumeAvailableLines(false)) yield event;
    }

    buffer += decoder.decode();
    for (const event of consumeAvailableLines(true)) yield event;
    completed = true;
  } finally {
    cancellation.dispose();
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // The source may already be errored. Releasing the lock still matters.
      }
    }
    reader.releaseLock();
  }
}

function messageForCode(code: SseParserErrorCode): string {
  if (code === 'malformed_json') return 'The event stream contained malformed JSON';
  if (code === 'stream_interrupted') return 'The event stream was interrupted';
  return 'The event stream ended with an incomplete frame';
}

function findNewline(
  value: string,
  start: number,
): Readonly<{ index: number; length: 1 | 2 }> | null {
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (character === '\n') return { index, length: 1 };
    if (character === '\r') {
      return {
        index,
        length: value[index + 1] === '\n' ? 2 : 1,
      };
    }
  }
  return null;
}

type Cancellation = Readonly<{
  dispose: () => void;
  race: <T>(operation: Promise<T>) => Promise<T>;
  throwIfAborted: () => void;
}>;

function createCancellation(signal: AbortSignal | undefined): Cancellation {
  let aborted = signal?.aborted === true;
  let rejectCancellation: (error: SseParserAbortError) => void = () => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  void cancellation.catch(() => undefined);
  const abort = () => {
    if (aborted) return;
    aborted = true;
    rejectCancellation(new SseParserAbortError());
  };
  signal?.addEventListener('abort', abort, { once: true });

  return {
    dispose: () => signal?.removeEventListener('abort', abort),
    race: <T>(operation: Promise<T>) => Promise.race([operation, cancellation]),
    throwIfAborted: () => {
      if (aborted) throw new SseParserAbortError();
    },
  };
}
