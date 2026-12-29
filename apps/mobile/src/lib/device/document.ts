import * as DocumentPicker from 'expo-document-picker';

const SUPPORTED_DOCUMENT_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/heic',
  'image/heif',
];

export type SelectedDocument = {
  uri: string;
  name: string;
  mimeType: string;
  size: number | undefined;
};

export type DocumentResult =
  { status: 'cancelled' } | { status: 'selected'; document: SelectedDocument };

export async function pickDocument(): Promise<DocumentResult> {
  const result = await DocumentPicker.getDocumentAsync({
    type: SUPPORTED_DOCUMENT_TYPES,
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (result.canceled) return { status: 'cancelled' };

  const asset = result.assets[0];
  if (!asset) throw new Error('The document picker did not return a file');

  return {
    status: 'selected',
    document: {
      uri: asset.uri,
      name: asset.name.length > 0 ? asset.name : 'document',
      mimeType: asset.mimeType ?? 'application/octet-stream',
      size: asset.size,
    },
  };
}
