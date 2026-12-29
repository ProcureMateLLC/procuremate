import Link from 'next/link';
import type { ReactNode } from 'react';
import { I, type IconKey } from './icons';

interface GettingStartedAction {
  label: string;
  href: string;
  primary?: boolean;
  icon?: IconKey;
}

interface Props {
  /** IconKey to render as the hero icon. */
  icon?: IconKey;
  title: string;
  description: ReactNode;
  actions?: GettingStartedAction[];
}

/**
 * First-run / zero-data hero used across every page when the org has no
 * inventory yet. Built on the page-shell `.card` so it matches the existing
 * design language without pulling in the Tailwind shadcn EmptyState.
 *
 * The primary action across the app should always be "Add your first item"
 * (`/inventory/new`) — every other surface only becomes useful once
 * inventory exists.
 */
export function GettingStarted({ icon, title, description, actions }: Props) {
  return (
    <div
      className="card"
      style={{
        padding: '52px 32px',
        textAlign: 'center',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      <div style={{ position: 'relative' }}>
        {icon && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'center',
              marginBottom: 14,
              filter: 'drop-shadow(0 4px 18px color-mix(in oklch, var(--accent) 25%, transparent))',
            }}
          >
            <span
              style={{ display: 'inline-flex', transform: 'scale(3.25)', color: 'var(--accent)' }}
            >
              {I[icon]}
            </span>
          </div>
        )}
        <h2
          style={{
            fontSize: 22,
            fontWeight: 600,
            letterSpacing: '-0.01em',
            margin: '0 0 10px',
            color: 'var(--pm-ink)',
          }}
        >
          {title}
        </h2>
        <p
          style={{
            fontSize: 14,
            color: 'var(--pm-ink-3)',
            margin: '0 auto 24px',
            maxWidth: 480,
            lineHeight: 1.55,
          }}
        >
          {description}
        </p>
        {actions && actions.length > 0 && (
          <div
            style={{
              display: 'flex',
              gap: 10,
              justifyContent: 'center',
              flexWrap: 'wrap',
            }}
          >
            {actions.map((a) => (
              <Link
                key={a.href + a.label}
                href={a.href}
                className={a.primary ? 'btn primary' : 'btn'}
              >
                {a.icon && I[a.icon]}
                {a.label}
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
