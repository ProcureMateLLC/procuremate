import type { AuthorizedResponseLease, AuthorizedTransport } from '../authorized-transport';
import { CHAT_ATTACHMENT_MAX_BYTES, uploadChatAttachment } from '../chat-attachment';
const attachment = { path: 'org/org-1/file.pdf', mime: 'application/pdf', name: 'invoice.pdf' };
const document = {
  uri: 'file:///invoice.pdf',
  name: 'invoice.pdf',
  mimeType: 'application/pdf',
  size: 10,
};
function setup(value = attachment) {
  const dispose = jest.fn();
  const lease: AuthorizedResponseLease = {
    dispose,
    race: (promise) => promise,
    signal: new AbortController().signal,
    throwIfAborted: jest.fn(),
    response: new Response(
      JSON.stringify({ ok: true, data: { attachment: value, signedUrl: null } }),
    ),
  };
  const transport: AuthorizedTransport = { request: jest.fn().mockResolvedValue(lease) };
  const options = {
    organizationId: 'org-1',
    transport,
    readFile: jest.fn(() => ({ exists: true, size: 10 })),
  };
  return { dispose, transport, options };
}
it('uploads a native multipart descriptor and returns the verified reference', async () => {
  const { dispose, transport, options } = setup();
  await expect(uploadChatAttachment(document, options)).resolves.toEqual(attachment);
  expect(transport.request).toHaveBeenCalledWith(
    '/api/mobile/chat/attachments',
    expect.objectContaining({ method: 'POST', body: expect.any(FormData) }),
  );
  expect(dispose).toHaveBeenCalledTimes(1);
});
it.each([0, CHAT_ATTACHMENT_MAX_BYTES + 1])(
  'rejects actual file size %s before network access',
  async (size) => {
    const { transport, options } = setup();
    options.readFile.mockReturnValue({ exists: true, size });
    await expect(uploadChatAttachment(document, options)).rejects.toThrow();
    expect(transport.request).not.toHaveBeenCalled();
  },
);
it('rejects unsupported files before network access', async () => {
  const { transport, options } = setup();
  await expect(
    uploadChatAttachment({ ...document, mimeType: 'text/html' }, options),
  ).rejects.toThrow('Choose a PDF');
  expect(transport.request).not.toHaveBeenCalled();
});
it.each(['org/other/file.pdf', 'org/org-1/../file.pdf', 'org/org-1/%2e%2e'])(
  'rejects untrusted returned paths %s',
  async (path) => {
    const { dispose, options } = setup({ ...attachment, path });
    await expect(uploadChatAttachment(document, options)).rejects.toThrow('could not be verified');
    expect(dispose).toHaveBeenCalled();
  },
);
