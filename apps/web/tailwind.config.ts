import type { Config } from 'tailwindcss';
import animate from 'tailwindcss-animate';

const config: Config = {
  darkMode: ['class'],
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}', './lib/**/*.{ts,tsx}'],
  theme: {
    container: {
      center: true,
      padding: '1rem',
      screens: { '2xl': '1400px' },
    },
    extend: {
      // Brand colors — exposed as direct utilities (bg-aqua, text-navy, …)
      // *and* mapped to shadcn semantic tokens via CSS variables in globals.css.
      colors: {
        aqua: {
          DEFAULT: '#6FF1F4',
          hover: '#4DE5E9',
          soft: '#E5FBFC',
          tint: '#EFF9FA',
        },
        // The one text colour family (design.css --pm-ink*). Unlike navy it
        // follows the theme, so text-ink stays readable in dark mode.
        ink: {
          DEFAULT: 'var(--pm-ink)',
          2: 'var(--pm-ink-2)',
          3: 'var(--pm-ink-3)',
        },
        navy: {
          DEFAULT: '#00143F',
          80: 'rgba(0, 20, 63, 0.8)',
          70: 'rgba(0, 20, 63, 0.7)',
          60: 'rgba(0, 20, 63, 0.6)',
          50: 'rgba(0, 20, 63, 0.5)',
          40: 'rgba(0, 20, 63, 0.4)',
          10: 'rgba(0, 20, 63, 0.1)',
        },
        green: {
          DEFAULT: '#044744',
          soft: '#E5F4F2',
        },
        // Status tokens — derived from brand palette. Always use these instead
        // of raw hex (#B45309 amber, #B91C1C red, etc).
        success: {
          DEFAULT: '#044744',
          soft: '#E5F4F2',
        },
        warning: {
          DEFAULT: '#B45309',
          soft: '#FEF3C7',
        },
        danger: {
          DEFAULT: '#B91C1C',
          soft: '#FEE2E2',
        },
        info: {
          DEFAULT: '#00143F',
          soft: '#E5FBFC',
        },
        // shadcn semantic tokens (HSL space-separated). Mapped to brand in globals.css.
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
      },
      fontFamily: {
        sans: ['var(--font-manrope)', 'Manrope', 'system-ui', 'sans-serif'],
      },
      fontSize: {
        // Type scale from the brand spec
        display: ['56px', { lineHeight: '1.1', letterSpacing: '-0.02em' }],
        h1: ['36px', { lineHeight: '1.15', letterSpacing: '-0.015em' }],
        h2: ['28px', { lineHeight: '1.2', letterSpacing: '-0.01em' }],
        h3: ['20px', { lineHeight: '1.25' }],
        h4: ['16px', { lineHeight: '1.4' }],
        'body-lg': ['18px', { lineHeight: '1.55' }],
        body: ['15px', { lineHeight: '1.55' }],
        'body-sm': ['14px', { lineHeight: '1.5' }],
        caption: ['13px', { lineHeight: '1.4', letterSpacing: '0.01em' }],
        tiny: ['11px', { lineHeight: '1.3', letterSpacing: '0.04em' }],
      },
      borderRadius: {
        // Brand spec: rounded, friendly (8/10/16/20) plus pill 999px.
        sm: '8px',
        md: '10px',
        DEFAULT: '10px',
        lg: '16px',
        xl: '20px',
        pill: '999px',
      },
      boxShadow: {
        // Navy-tinted shadows keep us in-brand
        sm: '0 1px 2px rgba(0, 20, 63, 0.04)',
        md: '0 4px 12px rgba(0, 20, 63, 0.08)',
        lg: '0 12px 32px rgba(0, 20, 63, 0.12)',
        aqua: '0 4px 16px rgba(111, 241, 244, 0.3)',
      },
      keyframes: {
        'aqua-pulse': {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.5' },
        },
      },
      animation: {
        'aqua-pulse': 'aqua-pulse 1.2s ease-in-out infinite',
      },
    },
  },
  plugins: [animate],
};

export default config;
