import { ResetPasswordForm } from '@/components/auth/reset-password-form';
import { Logo } from '@/components/brand/logo';
import { BrandHomeLink } from '@/components/brand/brand-home-link';

export default function ResetPasswordPage() {
  return (
    <div className="pm-auth-screen pm-auth-recovery flex min-h-screen flex-col bg-white px-6 py-12 sm:px-12">
      <BrandHomeLink className="pm-auth-logo">
        <Logo priority height={32} withAi />
      </BrandHomeLink>
      <main className="pm-auth-content mx-auto mt-12 w-full max-w-md space-y-8">
        <div>
          <h1 className="text-h1 font-bold text-navy">Choose a new password</h1>
          <p className="mt-2 text-body text-navy-60">At least 8 characters.</p>
        </div>
        <ResetPasswordForm />
      </main>
    </div>
  );
}
