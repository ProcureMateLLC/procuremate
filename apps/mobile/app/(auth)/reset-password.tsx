import { Redirect } from 'expo-router';
import { useEffect } from 'react';

import { AuthRoute } from '../../src/features/auth/auth-route';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function ResetPasswordRoute() {
  const { passwordResetAuthorized, revokePasswordReset, state } = useSessionBootstrap();

  useEffect(() => revokePasswordReset, [revokePasswordReset]);

  if (state.status === 'checking') return null;
  if (!passwordResetAuthorized || state.status === 'signed_out') {
    return <Redirect href={state.status === 'signed_out' ? '/(auth)/sign-in' : '/'} />;
  }

  return <AuthRoute mode="reset_password" />;
}
