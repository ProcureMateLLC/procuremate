export const ARGUS_SEED_PROMPTS = [
  { key: 'whats-low', label: "What's low?", prompt: "What's running low right now?" },
  { key: 'make-request', label: 'Make a request', prompt: 'Help me make a stock request.' },
  {
    key: 'receive-delivery',
    label: 'Receive a delivery',
    prompt: 'What deliveries are waiting to be received?',
  },
  {
    key: 'find-savings',
    label: 'Where can I save?',
    prompt: 'Where can ProcureMate save money right now?',
  },
] as const;

export type ArgusSeedPromptKey = (typeof ARGUS_SEED_PROMPTS)[number]['key'];

export function isArgusSeedPromptKey(value: unknown): value is ArgusSeedPromptKey {
  return typeof value === 'string' && ARGUS_SEED_PROMPTS.some((prompt) => prompt.key === value);
}

export function resolveArgusSeedPrompt(key: ArgusSeedPromptKey): string {
  const match = ARGUS_SEED_PROMPTS.find((prompt) => prompt.key === key);
  if (match === undefined) return '';
  return match.prompt;
}
