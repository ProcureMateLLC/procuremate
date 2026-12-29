export function isVerifiedVendorOfferUrl(value: string): boolean {
  if (/[\\\u0000-\u0020\u007f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.username === '' &&
      url.password === '' &&
      url.hostname.length > 0
    );
  } catch {
    return false;
  }
}
