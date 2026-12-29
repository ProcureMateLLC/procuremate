/** Canonicalize a real unicast device MAC; reject EPRs and sentinel addresses. */
export function normalizeCameraMac(value: string | null | undefined): string | null {
  const candidate = value?.trim() ?? '';
  let compact: string;
  if (/^[0-9a-fA-F]{12}$/.test(candidate)) {
    compact = candidate;
  } else if (/^[0-9a-fA-F]{2}([:-])(?:[0-9a-fA-F]{2}\1){4}[0-9a-fA-F]{2}$/.test(candidate)) {
    compact = candidate.replaceAll(':', '').replaceAll('-', '');
  } else {
    return null;
  }

  const octets = compact.match(/.{2}/g)?.map((octet) => Number.parseInt(octet, 16));
  if (
    !octets ||
    octets.every((octet) => octet === 0) ||
    octets.every((octet) => octet === 0xff) ||
    ((octets[0] ?? 1) & 1) === 1
  ) {
    return null;
  }
  return octets.map((octet) => octet.toString(16).padStart(2, '0').toUpperCase()).join(':');
}
