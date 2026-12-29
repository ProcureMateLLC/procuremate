/**
 * A store account's authenticator setup key, as the connect form takes it.
 *
 * Zinc signs in to the store with the setup key (`totp_secret`, the base32 key
 * an authenticator app is set up from) and generates its own codes. A one-time
 * code typed in its place (6–8 digits) connects fine and then fails the first
 * order once it has expired, so both the form and the route refuse one.
 */
export function looksLikeOneTimeCode(value: string): boolean {
  return /^\d{6,8}$/.test(value.replace(/\s/g, ''));
}

export const ONE_TIME_CODE_MESSAGE =
  'That looks like a one-time code. Enter the setup key your store showed when you added the authenticator app.';
