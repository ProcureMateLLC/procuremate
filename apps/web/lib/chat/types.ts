// Argus wire types are shared with the native app. Keep this compatibility
// module so existing web imports do not fork a second contract.
import type { WriteProposal } from '@procuremate/shared-types';

export type {
  ChatAttachmentRef,
  ChatMessagePayload,
  ChatProposalEdits,
  ChatStreamEvent,
  ConfirmInvoiceLine,
  FileAction,
  FollowUp,
  FollowUpDestination,
  LoopEvent,
  ParsedItem,
  ReadSummary,
  StreamedMessage,
  WriteProposal,
} from '@procuremate/shared-types';

export type SanitizedErrorCategory =
  'permission denied' | 'not found' | 'invalid input' | 'temporary failure';

export interface ToolCallInput {
  name: string;
  input: Record<string, unknown>;
}

interface ToolReadResult {
  kind: 'read';
  data: unknown;
  resultCount: number;
}

export interface ToolWriteResult {
  kind: 'write';
  proposal: WriteProposal;
}

interface ToolErrorResult {
  kind: 'error';
  error: SanitizedErrorCategory;
  detail?: string;
}

export type ToolResult = ToolReadResult | ToolWriteResult | ToolErrorResult;
