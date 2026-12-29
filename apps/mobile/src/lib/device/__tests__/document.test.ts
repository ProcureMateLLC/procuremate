import * as DocumentPicker from 'expo-document-picker';

import { pickDocument } from '../document';

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));

const getDocument = jest.mocked(DocumentPicker.getDocumentAsync);

beforeEach(() => {
  jest.clearAllMocks();
});

it('returns an explicit cancellation when the document chooser closes', async () => {
  getDocument.mockResolvedValue({ canceled: true, assets: null });

  await expect(pickDocument()).resolves.toEqual({
    status: 'cancelled',
  });
});

it('copies one supported document into app-private cache and normalizes metadata', async () => {
  getDocument.mockResolvedValue({
    canceled: false,
    assets: [
      {
        uri: 'file:///private/invoice.pdf',
        name: 'invoice.pdf',
        mimeType: 'application/pdf',
        size: 4812,
        lastModified: 1_754_000_000,
      },
    ],
  });

  await expect(pickDocument()).resolves.toEqual({
    status: 'selected',
    document: {
      uri: 'file:///private/invoice.pdf',
      name: 'invoice.pdf',
      mimeType: 'application/pdf',
      size: 4812,
    },
  });
  expect(getDocument).toHaveBeenCalledWith({
    type: ['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/heif'],
    copyToCacheDirectory: true,
    multiple: false,
  });
});

it('uses safe metadata defaults when the platform omits optional values', async () => {
  getDocument.mockResolvedValue({
    canceled: false,
    assets: [
      {
        uri: 'file:///private/provider-file',
        name: '',
        mimeType: undefined,
        size: undefined,
        lastModified: 0,
      },
    ],
  });

  await expect(pickDocument()).resolves.toMatchObject({
    status: 'selected',
    document: {
      name: 'document',
      mimeType: 'application/octet-stream',
      size: undefined,
    },
  });
});
