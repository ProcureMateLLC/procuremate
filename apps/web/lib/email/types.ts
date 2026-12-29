/** The shape every email builder returns: an HTML body plus a plaintext fallback. */
export interface Email {
  subject: string;
  html: string;
  text: string;
}
