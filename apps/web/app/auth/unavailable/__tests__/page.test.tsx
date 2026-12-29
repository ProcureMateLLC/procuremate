import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import SessionUnavailablePage from '../page';

afterEach(cleanup);

it('offers a full navigation back to the intended screen', async () => {
  render(
    await SessionUnavailablePage({
      searchParams: Promise.resolve({ next: '/inventory?room=one' }),
    }),
  );
  expect(screen.getByRole('heading', { name: 'Could not connect' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'Try again' })).toHaveAttribute(
    'href',
    '/inventory?room=one',
  );
  expect(screen.getByRole('link', { name: 'Email support' })).toHaveAttribute(
    'href',
    'mailto:support@procuremateai.com',
  );
});

it.each([
  'https://evil.test',
  '//evil.test',
  '/\\evil.test',
  '/auth/unavailable?next=/auth/unavailable',
])('does not retry an unsafe or looping destination: %s', async (next) => {
  render(await SessionUnavailablePage({ searchParams: Promise.resolve({ next }) }));
  expect(screen.getByRole('link', { name: 'Try again' })).toHaveAttribute('href', '/dashboard');
});
