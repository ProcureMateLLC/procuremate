import * as WebBrowser from 'expo-web-browser';

import { createWebHandoff } from '../../api/web-handoff';
import { openSignedWebHandoff } from '../../device/browser';

jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn() }));

const openBrowser = jest.mocked(WebBrowser.openBrowserAsync);
const productionOrigin = 'https://www.procuremateai.com';

beforeEach(() =>
  openBrowser
    .mockReset()
    .mockResolvedValue({ type: 'dismiss' } as unknown as Awaited<ReturnType<typeof openBrowser>>),
);

it('requests the signed destination then opens only its canonical continuation URL', async () => {
  const requestSignedUrl = jest
    .fn()
    .mockResolvedValue('https://www.procuremateai.com/mobile-continue?token=signed-token');

  await createWebHandoff({
    openUrl: (url) => openSignedWebHandoff(url, productionOrigin),
    requestSignedUrl,
  }).open('locations');

  expect(requestSignedUrl).toHaveBeenCalledWith('locations');
  expect(openBrowser).toHaveBeenCalledWith(
    'https://www.procuremateai.com/mobile-continue?token=signed-token',
  );
});

it('passes every declared destination through the signed server authorization seam', async () => {
  const requestSignedUrl = jest
    .fn()
    .mockResolvedValue('https://www.procuremateai.com/mobile-continue?token=signed-token');
  const openUrl = jest.fn().mockResolvedValue(undefined);
  const handoff = createWebHandoff({ openUrl, requestSignedUrl });
  await handoff.open('settings-billing');
  expect(requestSignedUrl).toHaveBeenCalledWith('settings-billing');
  expect(openUrl).toHaveBeenCalledTimes(1);
});

it('asks for a destination alone, with no record to scope it to', async () => {
  const requestSignedUrl = jest
    .fn()
    .mockResolvedValue('https://www.procuremateai.com/mobile-continue?token=signed-token');
  const openUrl = jest.fn().mockResolvedValue(undefined);
  const handoff = createWebHandoff({ openUrl, requestSignedUrl });

  await handoff.open('inventory');

  expect(requestSignedUrl).toHaveBeenCalledWith('inventory');
});

it.each([
  'http://www.procuremateai.com/mobile-continue?token=signed',
  'https://procuremateai.com/mobile-continue?token=signed',
  'https://www.procuremateai.com:444/mobile-continue?token=signed',
  'https://www.procuremateai.com/locations?token=signed',
  'https://www.procuremateai.com/mobile-continue',
  'https://www.procuremateai.com/mobile-continue?token=',
  'https://www.procuremateai.com/mobile-continue?token=one&token=two',
  'https://www.procuremateai.com/mobile-continue?token=signed&next=evil',
  'https://www.procuremateai.com/mobile-continue?token=signed#fragment',
  'https://user@www.procuremateai.com/mobile-continue?token=signed',
])('refuses unsafe browser handoff URL %s', async (url) => {
  await expect(openSignedWebHandoff(url, productionOrigin)).rejects.toThrow(
    'signed web destination',
  );
  expect(openBrowser).not.toHaveBeenCalled();
});

it('accepts the exact configured canonical preview origin without widening navigation', async () => {
  await openSignedWebHandoff(
    'https://preview.procuremate.example/mobile-continue?token=signed',
    'https://preview.procuremate.example',
  );
  expect(openBrowser).toHaveBeenCalledWith(
    'https://preview.procuremate.example/mobile-continue?token=signed',
  );
});
