import { createDefaultAuthorizedTransport } from './authorized-transport';

/** Native authenticated image read; retailer imagery stays in memory and never exposes a bearer token to a retailer. */
export async function loadProductImage(
  sourceUrl: string,
  signal: AbortSignal,
): Promise<string | null> {
  const lease = await createDefaultAuthorizedTransport().request(
    `/api/mobile/product-image?url=${encodeURIComponent(sourceUrl)}`,
    { signal },
  );
  try {
    if (!lease.response.ok) return null;
    const blob = await lease.race(lease.response.blob());
    if (blob.size > 6_000_000 || !blob.type.startsWith('image/')) return null;
    const data = await lease.race(
      new Promise<string | null>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => reject(new Error('Product image could not load'));
        reader.readAsDataURL(blob);
      }),
    );
    lease.throwIfAborted();
    return data;
  } finally {
    lease.dispose();
  }
}
