import type { ChangeRow } from './changes';

/**
 * Flatten the timeline's on-screen rows into CSV records.
 *
 * Takes the rows the page already built, filtered and grouped — so the export is
 * exactly what the user is looking at. The Activity page's export instead hit a
 * fixed last-30-days endpoint with none of the active filters, producing a file
 * that quietly disagreed with the list above the button.
 */
export const CHANGE_CSV_HEADERS = [
  'When',
  'Type',
  'Item',
  'Change',
  'Balance after',
  'From',
  'To',
  'Source',
  'Person',
] as const;

export function changeRowsToCsv(
  rows: ChangeRow[],
  roomNames: Map<string, string>,
): (string | number)[][] {
  return rows.map((r) => {
    if (r.kind === 'transfer') {
      return [
        r.createdAt,
        'Move',
        r.name,
        r.quantity,
        '',
        r.fromRoomName,
        r.toRoomName,
        'transfer',
        r.actorName ?? '',
      ];
    }
    if (r.kind === 'camera_info') {
      return [
        r.createdAt,
        'Rearranged',
        r.name,
        0,
        '',
        '',
        r.roomId ? (roomNames.get(r.roomId) ?? '') : '',
        'camera',
        '',
      ];
    }
    return [
      r.createdAt,
      // A grouped run is one row on screen; say so rather than exporting a
      // single edit that looks like it lost the other N-1.
      r.count && r.count > 1 ? `Change (${r.count}×)` : 'Change',
      r.name,
      r.delta,
      r.after,
      '',
      r.roomId ? (roomNames.get(r.roomId) ?? '') : '',
      r.source ?? '',
      r.actorName ?? '',
    ];
  });
}
