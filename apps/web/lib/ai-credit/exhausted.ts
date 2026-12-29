/**
 * The AI-credit-exhausted contract, shared by the server gate and the client.
 *
 * Kept in its own module (not in gate.ts) because gate.ts is server-only — it
 * pulls the service-role client — while the chat client needs the CODE to detect
 * a 402 and render the inline "Add credit" affordance. Both sides importing the
 * same literal is what makes the machine-readable contract real rather than a
 * string the two ends could drift on.
 */

/** Machine-readable marker on the 402 response; the chat client keys on it to
 *  render the buy-credit CTA instead of a generic error. */
export const AI_CREDIT_EXHAUSTED_CODE = 'ai_credit_exhausted';

export const AI_CREDIT_EXHAUSTED_MESSAGE =
  'Your AI credit for this month is used up. It resets on the 1st, or you can add credit now.';
