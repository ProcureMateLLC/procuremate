import type { ChatThreadSummary } from '@procuremate/shared-types';

/** Saved previews are plain text, even when the underlying answer contains Markdown. */
export function chatPreviewText(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .split('\n')
    .filter((line) => !/^\s*\|?\s*:?-{3,}[\s|:-]*$/.test(line))
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*\||\|\s*$/g, '')
        .replace(/\s*\|\s*/g, ' · '),
    )
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Search only fields returned by the saved-thread API; never imply a full-text transcript search. */
export function groupChatThreads(
  threads: readonly ChatThreadSummary[],
  search: string,
  now = new Date(),
): { label: string; threads: ChatThreadSummary[] }[] {
  const query = search.trim().toLocaleLowerCase();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const groups = new Map<string, ChatThreadSummary[]>();
  const timestamp = (thread: ChatThreadSummary) =>
    Date.parse(thread.last_message_at ?? thread.created_at);
  for (const thread of [...threads].sort((a, b) => (timestamp(b) || 0) - (timestamp(a) || 0))) {
    if (
      query &&
      !`${thread.title} ${thread.last_message_preview ?? ''}`.toLocaleLowerCase().includes(query)
    )
      continue;
    const date = new Date(timestamp(thread));
    const label = !Number.isFinite(date.getTime())
      ? 'Earlier'
      : date >= today
        ? 'Today'
        : date >= yesterday
          ? 'Yesterday'
          : new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(date);
    const group = groups.get(label) ?? [];
    group.push(thread);
    groups.set(label, group);
  }
  return [...groups].map(([label, grouped]) => ({ label, threads: grouped }));
}
