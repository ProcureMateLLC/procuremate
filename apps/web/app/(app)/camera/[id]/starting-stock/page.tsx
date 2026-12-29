import { cameraDisplayName } from '@/lib/cameras/display-name';
import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';
import { notFound, redirect } from 'next/navigation';
import { z } from 'zod';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import type { StartingStockPlan } from '@/lib/cameras/starting-stock';
import { loadStartingStockPlan, StartingStockRpcError } from '@/lib/cameras/starting-stock-load';
import { StartingStockForm } from './starting-stock-form';

export default async function StartingStockPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireSession();
  if (!canAdminister(session.role)) redirect('/camera');
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) notFound();
  const client = await createClient();
  const { data: camera, error } = await client
    .from('cameras')
    .select(
      'id, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
    )
    .eq('organization_id', session.organizationId)
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error('Camera could not be loaded');
  if (!camera) notFound();

  let plan: StartingStockPlan;
  try {
    plan = await loadStartingStockPlan(client, session.organizationId, camera.id);
  } catch (cause) {
    if (cause instanceof StartingStockRpcError) {
      const message = cause.message.trim().toLowerCase();
      if (message.startsWith('not found:')) notFound();
      if (message.startsWith('forbidden:')) redirect('/camera');
    }
    throw cause;
  }

  const cameraName = cameraDisplayName(camera.rooms, camera.id);
  return (
    <div className="cam-page">
      <PageHeader
        back={<BackLink href="/settings/cameras" label="Camera settings" />}
        title="Confirm starting stock"
        subtitle={
          <>
            <p>
              {cameraName} · Count what&apos;s in {plan.roomName ?? 'this room'} so the camera
              starts from the right numbers.
            </p>
            <p>{plan.lastCountedLabel}</p>
          </>
        }
      />
      <StartingStockForm cameraId={camera.id} initialPlan={plan} />
    </div>
  );
}
