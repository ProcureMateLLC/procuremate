import { Logo } from '@/components/brand/logo';
import { BrandHomeLink } from '@/components/brand/brand-home-link';
import { StepIndicator } from './step-indicator';

interface Props {
  children: React.ReactNode;
  /** 1-indexed current step. Omit to hide the progress bar. */
  currentStep?: number;
  steps?: { key: string; label: string }[];
  /** Small line above the card — e.g. "Welcome, Acme Co · Homeless Shelter setup". */
  eyebrow?: React.ReactNode;
  /** Headline above the card — emphasised one-liner. */
  headline?: React.ReactNode;
}

/**
 * Shared visual frame for the onboarding + setup flow. Renders a soft brand-
 * pattern background, a centered card with subtle elevation, and an optional
 * StepIndicator. Each step renders inside the card as plain markup — the
 * shell handles all the chrome (logo, progress, footer, spacing).
 */
export function OnboardingShell({ children, currentStep, steps, eyebrow, headline }: Props) {
  // max-w-3xl fits a 4-step indicator well.
  const maxWidth = 'max-w-3xl';

  return (
    <div className="brand-pattern-aqua brand-pattern-quiet relative flex min-h-screen flex-col">
      <header className="px-6 py-6 sm:px-10">
        <BrandHomeLink className="inline-flex" aria-label="ProcureMate home">
          <Logo height={28} withAi priority />
        </BrandHomeLink>
      </header>

      <main className="flex flex-1 items-start justify-center px-4 pb-16 pt-2 sm:pt-0">
        <div className={`w-full ${maxWidth}`}>
          {(Boolean(eyebrow) || Boolean(headline)) && (
            <div className="mb-6 text-center sm:text-left">
              {eyebrow && (
                <p className="mb-2 text-tiny font-semibold uppercase tracking-wider text-navy-60">
                  {eyebrow}
                </p>
              )}
              {headline && (
                <h1 className="text-h1 font-bold leading-tight text-navy">{headline}</h1>
              )}
            </div>
          )}

          {currentStep && steps && (
            <div className="mb-6">
              <StepIndicator current={currentStep} steps={steps} />
            </div>
          )}

          <div className="overflow-hidden rounded-xl border border-navy-10 bg-white shadow-lg">
            {children}
          </div>

          <SecurityFooter />
        </div>
      </main>
    </div>
  );
}

function SecurityFooter() {
  return (
    <p className="mt-6 text-center text-tiny text-navy-60">
      <a href="/privacy" className="underline">
        Privacy and data handling
      </a>
    </p>
  );
}
