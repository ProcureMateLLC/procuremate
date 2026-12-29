import { describe, it, expect } from 'vitest';
import {
  attachmentFromClipboard,
  CHAT_ATTACHMENT_ACCEPT,
  type ClipboardLike,
} from '@/lib/chat/clipboard';

function png(name = 'image.png'): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });
}

function clipboard(over: Partial<ClipboardLike> = {}): ClipboardLike {
  return { files: [], items: [], getData: () => '', ...over };
}

describe('attachmentFromClipboard', () => {
  it('returns null when nothing is on the clipboard', () => {
    expect(attachmentFromClipboard(clipboard())).toBeNull();
    expect(attachmentFromClipboard(null)).toBeNull();
  });

  it('stages a pasted screenshot from files', () => {
    const out = attachmentFromClipboard(clipboard({ files: [png()] }));
    expect(out?.type).toBe('image/png');
  });

  it('names a clipboard bitmap so the chip is not a mystery file', () => {
    expect(attachmentFromClipboard(clipboard({ files: [png()] }))?.name).toBe('pasted-image.png');
    expect(attachmentFromClipboard(clipboard({ files: [png('')] }))?.name).toBe('pasted-image.png');
  });

  it('keeps a real filename when a file is copied from the desktop', () => {
    const invoice = new File([new Uint8Array([1])], 'acme-invoice.pdf', {
      type: 'application/pdf',
    });
    expect(attachmentFromClipboard(clipboard({ files: [invoice] }))?.name).toBe('acme-invoice.pdf');
  });

  it('falls back to items when the browser only fills that (Safari)', () => {
    const file = png();
    const out = attachmentFromClipboard(
      clipboard({
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      }),
    );
    expect(out?.type).toBe('image/png');
  });

  it('ignores non-file items', () => {
    const out = attachmentFromClipboard(
      clipboard({
        items: [{ kind: 'string', type: 'text/html', getAsFile: () => null }],
      }),
    );
    expect(out).toBeNull();
  });

  it('lets text win when the clipboard carries both (spreadsheet paste)', () => {
    const out = attachmentFromClipboard(
      clipboard({
        files: [png()],
        getData: (f) => (f === 'text/plain' ? '50 toothbrushes\n30 shampoos' : ''),
      }),
    );
    expect(out).toBeNull();
  });

  it('still stages the image when the text is only whitespace', () => {
    const out = attachmentFromClipboard(clipboard({ files: [png()], getData: () => '   \n' }));
    expect(out?.name).toBe('pasted-image.png');
  });

  it('rejects a file type the attachment route would refuse', () => {
    const zip = new File([new Uint8Array([1])], 'stuff.zip', { type: 'application/zip' });
    expect(attachmentFromClipboard(clipboard({ files: [zip] }))).toBeNull();
  });

  it('accept string covers every type the route allows', () => {
    expect(CHAT_ATTACHMENT_ACCEPT.split(',')).toContain('image/png');
    expect(CHAT_ATTACHMENT_ACCEPT.split(',')).toContain('application/pdf');
  });
});
