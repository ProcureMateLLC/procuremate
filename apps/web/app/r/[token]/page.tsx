import type { Metadata } from 'next';
import { resolveRoomByToken } from '@/lib/room-qr/load';
import { getSession } from '@/lib/auth/session';
import { deriveUserName } from '@/components/design/format';
import { GuestUpload } from './guest-upload';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Add inventory',
  robots: { index: false, follow: false },
};

export default async function RoomQrPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const room = await resolveRoomByToken(token);

  if (!room) {
    return (
      <main className="pm-room-qr-shell">
        <div className="pm-home-card pm-room-qr-card">
          <h1 className="ai-sheet-title">This code is no longer active</h1>
          <p className="ai-sheet-sub">Ask an admin to print a fresh QR code for this room.</p>
        </div>
      </main>
    );
  }

  // Staff already signed in to THIS room's org skip the name gate: we derive a
  // display name from their email and hand it down, and the client auto-starts the
  // grant with it so they never retype it. A signed-in visitor from another org (or
  // an anonymous scanner) is treated as a guest and types a name.
  const session = await getSession();
  const signedInName =
    session?.organizationId === room.orgId ? deriveUserName(session.email) : null;

  return (
    <GuestUpload
      token={token}
      room={{ id: room.roomId, name: room.roomName }}
      signedInName={signedInName}
    />
  );
}
