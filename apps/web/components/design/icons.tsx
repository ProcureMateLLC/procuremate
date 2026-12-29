import type { ReactNode } from 'react';

const Ic = ({ children }: { children: ReactNode }) => (
  <svg
    viewBox="0 0 24 24"
    width={16}
    height={16}
    fill="none"
    stroke="currentColor"
    strokeWidth={1.6}
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {children}
  </svg>
);

/**
 * Inline icon set mirroring the design's icons.jsx — same path data,
 * same 1.6 stroke weight. Stable references so they can be embedded
 * directly in JSX (`{I.search}`).
 */
export const I = {
  dash: (
    <Ic>
      <rect x="3" y="3" width="7" height="9" rx="1.5" />
      <rect x="14" y="3" width="7" height="5" rx="1.5" />
      <rect x="14" y="12" width="7" height="9" rx="1.5" />
      <rect x="3" y="16" width="7" height="5" rx="1.5" />
    </Ic>
  ),
  box: (
    <Ic>
      <path d="M3 7l9-4 9 4v10l-9 4-9-4V7z" />
      <path d="M3 7l9 4 9-4" />
      <path d="M12 11v10" />
    </Ic>
  ),
  refresh: (
    <Ic>
      <path d="M3 12a9 9 0 0 1 15.5-6.3L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-15.5 6.3L3 16" />
      <path d="M3 21v-5h5" />
    </Ic>
  ),
  invoice: (
    <Ic>
      <path d="M6 3h9l3 3v15H6z" />
      <path d="M9 9h6M9 13h6M9 17h4" />
    </Ic>
  ),
  inbox: (
    <Ic>
      <path d="M3 13l3-8h12l3 8v6H3z" />
      <path d="M3 13h5l1 3h6l1-3h5" />
    </Ic>
  ),
  log: (
    <Ic>
      <path d="M5 4h11l3 3v13H5z" />
      <path d="M9 9h6M9 13h6M9 17h4" />
    </Ic>
  ),
  chart: (
    <Ic>
      <path d="M4 19V5" />
      <path d="M4 19h16" />
      <path d="M8 15l3-4 3 2 4-6" />
    </Ic>
  ),
  gear: (
    <Ic>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </Ic>
  ),
  search: (
    <Ic>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </Ic>
  ),
  bell: (
    <Ic>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 7 3 9H3c0-2 3-2 3-9z" />
      <path d="M10 21a2 2 0 0 0 4 0" />
    </Ic>
  ),
  plus: (
    <Ic>
      <path d="M12 5v14M5 12h14" />
    </Ic>
  ),
  chevD: (
    <Ic>
      <path d="m6 9 6 6 6-6" />
    </Ic>
  ),
  chevR: (
    <Ic>
      <path d="m9 6 6 6-6 6" />
    </Ic>
  ),
  check: (
    <Ic>
      <path d="m5 12 5 5L20 7" />
    </Ic>
  ),
  x: (
    <Ic>
      <path d="m6 6 12 12M18 6 6 18" />
    </Ic>
  ),
  bolt: (
    <Ic>
      <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z" />
    </Ic>
  ),
  send: (
    <Ic>
      <path d="M22 2 11 13" />
      <path d="m22 2-7 20-4-9-9-4 20-7z" />
    </Ic>
  ),
  mic: (
    <Ic>
      <rect x="9" y="3" width="6" height="12" rx="3" />
      <path d="M5 12a7 7 0 0 0 14 0" />
      <path d="M12 19v3" />
    </Ic>
  ),
  paperclip: (
    <Ic>
      <path d="M21 11.5 12.5 20a5 5 0 0 1-7-7L14 4.5a3.5 3.5 0 0 1 5 5L10.5 18a2 2 0 0 1-3-3L15 7.5" />
    </Ic>
  ),
  sparkle: (
    <Ic>
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.5 5.5l3 3M15.5 15.5l3 3M5.5 18.5l3-3M15.5 8.5l3-3" />
    </Ic>
  ),
  basket: (
    <Ic>
      <path d="M3 7h18l-2 12H5z" />
      <path d="m8 7 4-5 4 5" />
      <path d="M9 12v3M15 12v3" />
    </Ic>
  ),
  tag: (
    <Ic>
      <path d="M3 11V3h8l10 10-8 8z" />
      <circle cx="7.5" cy="7.5" r="1.2" />
    </Ic>
  ),
  alert: (
    <Ic>
      <path d="M12 3 2 21h20z" />
      <path d="M12 10v5M12 18v.5" />
    </Ic>
  ),
  trend: (
    <Ic>
      <path d="m3 17 6-6 4 4 8-9" />
      <path d="M14 6h7v7" />
    </Ic>
  ),
  sliders: (
    <Ic>
      <path d="M4 21V14M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3" />
      <circle cx="4" cy="12" r="2" />
      <circle cx="12" cy="10" r="2" />
      <circle cx="20" cy="14" r="2" />
    </Ic>
  ),
  reply: (
    <Ic>
      <path d="M9 17 4 12l5-5" />
      <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
    </Ic>
  ),
  camera: (
    <Ic>
      <rect x="3" y="6" width="18" height="13" rx="2" />
      <circle cx="12" cy="12.5" r="3.5" />
      <path d="M8 6 9.5 4h5L16 6" />
    </Ic>
  ),
  user: (
    <Ic>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </Ic>
  ),
  mail: (
    <Ic>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3 7 9 7 9-7" />
    </Ic>
  ),
  message: (
    <Ic>
      <path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z" />
    </Ic>
  ),
  card: (
    <Ic>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M2 10h20" />
    </Ic>
  ),
  pin: (
    <Ic>
      <path d="M12 17v5" />
      <path d="M9 10.76V6h6v4.76l3 3.24v2H6v-2z" />
    </Ic>
  ),
  eye: (
    <Ic>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </Ic>
  ),
  arrowDown: (
    <Ic>
      <path d="M12 5v14" />
      <path d="m5 12 7 7 7-7" />
    </Ic>
  ),
  arrowUp: (
    <Ic>
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </Ic>
  ),
  pencil: (
    <Ic>
      <path d="M17 3l4 4-12 12H5v-4z" />
    </Ic>
  ),
  dollar: (
    <Ic>
      <path d="M12 2v20" />
      <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
    </Ic>
  ),
  laptop: (
    <Ic>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M2 20h20" />
    </Ic>
  ),
  phone: (
    <Ic>
      <rect x="7" y="2" width="10" height="20" rx="2" />
      <path d="M11 18h2" />
    </Ic>
  ),
  wave: (
    <Ic>
      <path d="M8 4a2 2 0 0 1 4 0v6" />
      <path d="M12 6a2 2 0 0 1 4 0v8" />
      <path d="M16 8a2 2 0 0 1 4 0v6a8 8 0 0 1-16 0v-2a2 2 0 0 1 4 0" />
    </Ic>
  ),
  warning: (
    <Ic>
      <path d="M12 3 2 21h20z" />
      <path d="M12 10v4" />
      <path d="M12 17v.5" />
    </Ic>
  ),
};

export type IconKey = keyof typeof I;
