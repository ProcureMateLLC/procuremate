import { redirect } from 'next/navigation';
import { requireSession } from '@/lib/auth/session';

export default async function CameraPage() {
  await requireSession();
  redirect('/settings/cameras');
}
