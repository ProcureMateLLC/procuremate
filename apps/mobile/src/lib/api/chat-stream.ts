import type { ChatStreamEvent } from '@procuremate/shared-types';
import { fetch as expoFetch } from 'expo/fetch';
import { z } from 'zod';

import { encodeRouteUuid } from '../navigation/route-id';
import {
  createDefaultAuthorizedTransport,
  type AuthorizedFetch,
  type AuthorizedTransport,
} from './authorized-transport';
import { chatStreamEventSchema } from './chat';
import { chatAttachmentSchema } from './chat-attachment';
import { parseApiErrorResponse } from './client';
import { ApiAbortError, type ApiProblem } from './envelope';
import { parseSseJsonStream, SseParserAbortError, SseParserError } from './sse-parser';

const turnInputSchema = z
  .object({
    threadId: z.string().uuid(),
    message: z.string().min(1).max(20_000),
    attachment: chatAttachmentSchema.optional(),
  })
  .strict();

export type ChatTurnInput = z.input<typeof turnInputSchema>;

export type ChatTurnStreamOptions = Readonly<{
  signal?: AbortSignal;
  timeoutMs?: number;
  transport?: AuthorizedTransport;
}>;

export async function* streamChatTurn(
  input: ChatTurnInput,
  options: ChatTurnStreamOptions = {},
): AsyncGenerator<ChatStreamEvent> {
  const parsedInput = turnInputSchema.parse(input);
  const body = {
    threadId: encodeRouteUuid(parsedInput.threadId),
    message: parsedInput.message,
    ...(parsedInput.attachment === undefined ? {} : { attachment: parsedInput.attachment }),
  };
  const transport =
    options.transport ?? createDefaultAuthorizedTransport(expoFetch as AuthorizedFetch);
  const lease = await transport.request('/api/chat/turn', {
    body: JSON.stringify(body),
    headers: {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
    },
    method: 'POST',
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
  let terminalSeen = false;

  try {
    if (!lease.response.ok) {
      await lease.race(parseApiErrorResponse(lease.response));
    }

    const contentType = lease.response.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.includes('text/event-stream') || lease.response.body === null) {
      throw incompatible(lease.response.status);
    }

    for await (const event of parseSseJsonStream(
      lease.response.body,
      (value) => chatStreamEventSchema.parse(value),
      { signal: lease.signal },
    )) {
      if (terminalSeen) throw incompatible(lease.response.status);
      terminalSeen = event.type === 'done' || event.type === 'error';
      yield event;
    }

    if (!terminalSeen) throw incompatible(lease.response.status);
  } catch (error) {
    if (
      terminalSeen &&
      (lease.signal.aborted ||
        options.signal?.aborted === true ||
        error instanceof SseParserAbortError ||
        (error instanceof SseParserError && error.code === 'stream_interrupted'))
    ) {
      return;
    }
    lease.throwIfAborted();
    if (options.signal?.aborted === true || error instanceof SseParserAbortError) {
      throw new ApiAbortError();
    }
    if (error instanceof SseParserError && error.code === 'stream_interrupted') {
      throw {
        kind: 'offline',
        message: 'The connection was interrupted',
      } satisfies ApiProblem;
    }
    if (error instanceof SseParserError || error instanceof z.ZodError) {
      throw incompatible(lease.response.status);
    }
    throw error;
  } finally {
    lease.dispose();
  }
}

function incompatible(status: number): ApiProblem {
  return {
    kind: 'incompatible',
    status,
    message: 'This version of ProcureMate cannot read the server response',
  };
}
