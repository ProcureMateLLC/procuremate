import type { ChatThreadSummary } from '@procuremate/shared-types';
import { chatPreviewText, groupChatThreads } from '../thread-history';
const thread = (id: string, date: string, preview: string | null = null): ChatThreadSummary => ({
  id,
  pinned: false,
  archived: false,
  title: id,
  created_at: date,
  last_message_at: date,
  last_message_preview: preview,
});

it('renders saved Markdown previews as readable text without table separators', () => {
  expect(
    chatPreviewText(
      '**2 items are critical — restock now:**\n| Item | On Hand | Par | Buy |\n| --- | ---: | --- | --- |',
    ),
  ).toBe('2 items are critical — restock now: Item · On Hand · Par · Buy');
  expect(chatPreviewText('See [gloves](https://example.com) and `wipes`.')).toBe(
    'See gloves and wipes.',
  );
  expect(chatPreviewText('Quantity: 2 * 3.')).toBe('Quantity: 2 * 3.');
});
it('groups local dates, orders newest first, and searches titles and saved previews', () => {
  const rows = [
    thread('older', '2026-08-01T12:00:00'),
    thread('today', '2026-09-10T09:00:00', 'Move gloves'),
    thread('yesterday', '2026-09-09T23:00:00'),
  ];
  expect(
    groupChatThreads(rows, '', new Date('2026-09-10T10:00:00')).map((group) => group.label),
  ).toEqual(['Today', 'Yesterday', 'August 2026']);
  expect(
    groupChatThreads(rows, ' GLOVES ', new Date('2026-09-10T10:00:00'))[0]?.threads.map(
      (row) => row.id,
    ),
  ).toEqual(['today']);
  expect(groupChatThreads(rows, 'missing')).toEqual([]);
});
