import * as WebBrowser from 'expo-web-browser';

import { readNativeRuntimeConfig } from '../../config/native-runtime';
import { isVerifiedVendorOfferUrl } from './vendor-offer';

export async function openVerifiedVendorOffer(value: string): Promise<void> {
  if (!isVerifiedVendorOfferUrl(value)) {
    throw new Error('ProcureMate could not verify this vendor destination');
  }
  await WebBrowser.openBrowserAsync(value);
}

export async function openSignedWebHandoff(
  value: string,
  canonicalOrigin = new URL(readNativeRuntimeConfig().EXPO_PUBLIC_API_BASE_URL).origin,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('ProcureMate could not verify the signed web destination');
  }
  const tokens = url.searchParams.getAll('token');
  const valid =
    url.origin === canonicalOrigin &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/mobile-continue' &&
    url.hash === '' &&
    [...url.searchParams.keys()].length === 1 &&
    tokens.length === 1 &&
    (tokens[0]?.length ?? 0) > 0;
  if (!valid) throw new Error('ProcureMate could not verify the signed web destination');
  await WebBrowser.openBrowserAsync(url.toString());
}
