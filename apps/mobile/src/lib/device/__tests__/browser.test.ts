import * as WebBrowser from 'expo-web-browser';

import { openVerifiedVendorOffer } from '../browser';

jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn() }));

const openBrowser = jest.mocked(WebBrowser.openBrowserAsync);

beforeEach(() => {
  openBrowser.mockReset();
  openBrowser.mockResolvedValue({ type: 'opened' } as never);
});

it.each(['https://supplier.example/item?sku=1', 'http://supplier.example/item'])(
  'opens a verified HTTP vendor offer: %s',
  async (url) => {
    await expect(openVerifiedVendorOffer(url)).resolves.toBeUndefined();
    expect(openBrowser).toHaveBeenCalledWith(url);
  },
);

it.each([
  'javascript:alert(1)',
  '//evil.example/item',
  'https://trusted.example@evil.example/item',
  'https://trusted.example\\@evil.example/item',
  'https://supplier.example/\nitem',
])('rejects an unsafe vendor offer without opening the browser: %s', async (url) => {
  await expect(openVerifiedVendorOffer(url)).rejects.toThrow(
    'ProcureMate could not verify this vendor destination',
  );
  expect(openBrowser).not.toHaveBeenCalled();
});

it('surfaces a browser-open failure to the caller', async () => {
  openBrowser.mockRejectedValue(new Error('Browser unavailable'));

  await expect(openVerifiedVendorOffer('https://supplier.example/item')).rejects.toThrow(
    'Browser unavailable',
  );
});
