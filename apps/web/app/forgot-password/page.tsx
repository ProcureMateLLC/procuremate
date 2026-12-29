import Link from 'next/link';
import { ForgotPasswordForm } from '@/components/auth/forgot-password-form';
import { Logo } from '@/components/brand/logo';
import { BrandHomeLink } from '@/components/brand/brand-home-link';

export default function ForgotPasswordPage() {
  return (
    <div className="pm-auth-screen pm-auth-recovery flex min-h-screen flex-col bg-white px-6 py-12 sm:px-12">
      <BrandHomeLink className="pm-auth-logo">
        <Logo priority height={32} withAi />
      </BrandHomeLink>
      <main className="pm-auth-content mx-auto mt-12 w-full max-w-md space-y-8">
        <div>
          <h1 className="text-h1 font-bold text-navy">Reset your password</h1>
          <p className="mt-2 text-body text-navy-60">
            Enter your email and we&apos;ll send you a link to set a new password.
          </p>
        </div>
        <ForgotPasswordForm />
        <p className="text-center text-body-sm text-navy-60">
          Remembered it?{' '}
          <Link href="/login" className="font-medium text-navy underline underline-offset-4">
            Sign in
          </Link>
        </p>
      </main>
    </div>
  );
}
