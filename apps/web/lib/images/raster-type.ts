/** Match the declared raster type to its binary signature before serving bytes. */
export function rasterContentType(bytes: Uint8Array, declared: string): string | null {
  const type = declared.split(';', 1)[0]?.trim().toLowerCase();
  const starts = (...signature: number[]) =>
    signature.every((value, index) => bytes[index] === value);
  const ascii = (offset: number, value: string) =>
    [...value].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
  if (type === 'image/jpeg' && starts(0xff, 0xd8, 0xff)) return type;
  if (type === 'image/png' && starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return type;
  if (type === 'image/gif' && (ascii(0, 'GIF87a') || ascii(0, 'GIF89a'))) return type;
  if (type === 'image/webp' && bytes.length >= 16 && ascii(0, 'RIFF') && ascii(8, 'WEBP')) {
    const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
    if (size + 8 === bytes.length && ['VP8 ', 'VP8L', 'VP8X'].some((chunk) => ascii(12, chunk)))
      return type;
  }
  if (type === 'image/avif' && bytes.length >= 16 && ascii(4, 'ftyp')) {
    const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    if (size >= 16 && size <= bytes.length && size % 4 === 0) {
      for (let offset = 8; offset < size; offset += 4) {
        // Offset 12 is the minor version, not a compatible brand.
        if (offset !== 12 && (ascii(offset, 'avif') || ascii(offset, 'avis'))) return type;
      }
    }
  }
  return null;
}
