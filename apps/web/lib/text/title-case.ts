/**
 * Title-case a user-entered name: capitalize the first letter of every word and
 * lowercase the rest, collapsing runs of internal whitespace to a single space.
 * Applied at the write boundary (Zod transforms in lib/validation/schemas) and
 * in the room edit flow so room, building, and camera names are stored
 * consistently no matter how they were typed — "KITCHEN", "break  room",
 * "break-room cam" all normalize to "Kitchen", "Break Room", "Break-Room Cam".
 *
 * A word starts at the beginning of the string or after whitespace or a
 * separator (-, /, (), so hyphenated and parenthesized names capitalize too.
 */
export function toTitleCase(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(
      /(^|[\s\-/(])(\p{L})/gu,
      (_m, lead: string, letter: string) => lead + letter.toUpperCase(),
    );
}
