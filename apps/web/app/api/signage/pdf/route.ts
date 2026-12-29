import { requireSession } from '@/lib/auth/session';
import { isRedirectError } from 'next/dist/client/components/redirect-error';
import { fromError } from '@/lib/api/respond';
import { buildMonitoringNotice, NOTICE_FILENAME } from '@/lib/signage/notice';
import { noticePdfResponse } from '@/lib/signage/pdf';

export const runtime = 'nodejs';

/** Download the org's monitoring notice as a PDF. requireSession redirects to
 *  /login when unauthenticated (a plain GET navigation, so a redirect is fine). */
export async function GET() {
  try {
    const session = await requireSession();
    const notice = buildMonitoringNotice({
      vertical: session.vertical,
      facilityName: session.organizationName,
      date: new Date().toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      }),
    });
    return await noticePdfResponse(notice, NOTICE_FILENAME);
  } catch (error) {
    if (isRedirectError(error)) throw error;
    return fromError(error);
  }
}
