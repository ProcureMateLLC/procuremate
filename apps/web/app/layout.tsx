import type { Metadata, Viewport } from 'next';
import Script from 'next/script';
import { DM_Sans, Manrope, DM_Mono } from 'next/font/google';
import { Providers } from '@/components/shared/providers';
import { ServiceWorkerRegistration } from '@/components/shared/service-worker-registration';
import './globals.css';

const dmSans = DM_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '900'],
  variable: '--font-dm-sans',
  display: 'swap',
});

// Self-hosted at build time by next/font — no runtime request to
// fonts.googleapis.com, so the PWA service worker never proxies a
// cross-origin fetch that CSP connect-src would block (and fonts work
// offline). The (app) design.css references this via var(--font-manrope).
const manrope = Manrope({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800'],
  variable: '--font-manrope',
  display: 'swap',
});

// DM Mono — the brand's button + detail typeface (Brand Guidelines §3.3/§3.4).
// Self-hosted at build time like the others; referenced via var(--font-dm-mono).
const dmMono = DM_Mono({
  subsets: ['latin'],
  weight: ['400', '500'],
  variable: '--font-dm-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: {
    default: 'ProcureMateAI',
    template: '%s · ProcureMateAI',
  },
  description:
    'Connect a camera to your stockroom or supply room. ProcureMate detects confirmed shelf changes and proposes inventory updates for review.',
  metadataBase: new URL(process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'),
  manifest: '/manifest.json',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'ProcureMateAI',
  },
  // Icons come from app/icon.svg, app/icon.png, and app/apple-icon.png via
  // Next.js's file-based metadata convention. Do not re-add icons.apple here:
  // the previous '/icons/apple-touch-icon.png' override pointed at a path the
  // Node icon-gen script never writes, so Next.js emitted a 404'ing link tag.
};

export const viewport: Viewport = {
  themeColor: '#00143F',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const isDev = process.env.NODE_ENV !== 'production';
  return (
    <html
      lang="en"
      data-scroll-behavior="smooth"
      suppressHydrationWarning
      className={`${dmSans.variable} ${manrope.variable} ${dmMono.variable}`}
    >
      <head>
        <meta
          name="procuremate-legacy-mac-upgrade"
          content="manual-reinstall-required-for-v1.0.0"
        />
      </head>
      <body suppressHydrationWarning className="min-h-screen bg-background font-sans antialiased">
        {/* FOUC-safe theme: replay the saved choice onto <html> before first
            paint. beforeInteractive (hoisted into <head> by Next) must live
            inside <body>, not as a direct child of <html>. Light = no attr. */}
        <Script id="pm-theme-init" strategy="beforeInteractive">
          {`(function(){try{var t=localStorage.getItem('pm-theme');if(t==='mid'||t==='dark'){document.documentElement.setAttribute('data-theme',t);}}catch(e){}})();`}
        </Script>
        {/* In dev, proactively unregister any service worker a prior PWA
            build left in the browser. PWA is disabled in development, so a
            lingering SW only intercepts fetches and floods the console. Also
            clears the SW's caches so cached HTML / fonts / icons can refresh. */}
        {isDev && (
          <Script id="dev-sw-killswitch" strategy="beforeInteractive">
            {`(function(){
              if (!('serviceWorker' in navigator)) return;
              navigator.serviceWorker.getRegistrations().then(function(rs){
                if (rs.length === 0) return;
                Promise.all(rs.map(function(r){ return r.unregister(); })).then(function(){
                  if (window.caches) {
                    caches.keys().then(function(ks){
                      Promise.all(ks.map(function(k){ return caches.delete(k); })).then(function(){
                        location.reload();
                      });
                    });
                  } else { location.reload(); }
                });
              }).catch(function(){});
            })();`}
          </Script>
        )}
        {!isDev && <ServiceWorkerRegistration />}
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
