import { redirect } from 'next/navigation';
import { getAuthUser } from '@/lib/auth/session';
import { HomeShell } from '@/components/home-redesign/home-shell';
import { Header } from '@/components/home-redesign/header';
import { Hero } from '@/components/home-redesign/hero';
import { Story } from '@/components/home-redesign/story';
import { Bento } from '@/components/home-redesign/bento';
import { Timeline } from '@/components/home-redesign/timeline';
import { Pricing } from '@/components/home-redesign/pricing';
import { Faq } from '@/components/home-redesign/faq';
import { FinalCta } from '@/components/home-redesign/final-cta';
import { Footer } from '@/components/home-redesign/footer';

export const metadata = {
  description:
    'ProcureMate watches the shelf area you choose, turns confirmed changes into reviewable count updates, and tells your team whether to move stock or buy.',
};

// Force per-request render so the auth-aware redirect below isn't cached.
export const dynamic = 'force-dynamic';

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Safety net: if Supabase's Site URL is misconfigured to localhost, OAuth
  // redirects land here as /?code=... instead of /auth/callback?code=...
  // Forward ALL query params (code, state, pkce, etc.) so the exchange
  // completes correctly under the PKCE flow.
  const params = await searchParams;
  if (params.code) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (typeof v === 'string') qs.set(k, v);
      else if (Array.isArray(v)) qs.set(k, v.join(','));
    }
    redirect(`/auth/callback?${qs.toString()}`);
  }

  // Authenticated users get the app, not the marketing site. Anything that
  // bounces a signed-in user to / (deep-link, stale tab, etc.) lands them in
  // the right place — fixes the "log in takes me back to marketing" report.
  const user = await getAuthUser();
  if (user) redirect('/dashboard');

  return (
    <HomeShell>
      <Header />
      <Hero />
      <Story />
      <Timeline />
      <Bento />
      <Pricing />
      <Faq />
      <FinalCta />
      <Footer />
    </HomeShell>
  );
}
