import { describe, expect, it } from 'vitest';
import { ProviderNotConfiguredError, ProviderRejectedError } from '../provider';

describe('provider error taxonomy', () => {
  it('carries the provider-supplied code and message on a rejection', () => {
    const err = new ProviderRejectedError('zinc', 'price_exceeded', 'Price above max_price');
    expect(err.code).toBe('price_exceeded');
    expect(err.message).toContain('Price above max_price');
    expect(err.provider).toBe('zinc');
  });

  it('names the provider in a not-configured error so the UI can say which', () => {
    const err = new ProviderNotConfiguredError('zinc');
    expect(err.provider).toBe('zinc');
    expect(err.name).toBe('ProviderNotConfiguredError');
  });
});
