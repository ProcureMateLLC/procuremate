import { ScreenModal } from '../../components/ui/screen-modal';
import type { MobileProductQueryScope } from '../../lib/query/query-key';
import type { ScanReviewItem } from '../scan/presentation';
import { ScanExperience, type ScanCaptureSource } from '../scan/scan-screen';

/** The same full-screen photo/video/barcode experience, fixed to the counted room. */
export function ShelfCapture({
  onCancel,
  onRead,
  roomId,
  roomName,
  scope,
}: Readonly<{
  onCancel: () => void;
  onRead: (items: readonly ScanReviewItem[], source: ScanCaptureSource) => void;
  roomId: string;
  roomName: string;
  scope: MobileProductQueryScope;
}>) {
  return (
    <ScreenModal
      visible
      animationType="slide"
      onRequestClose={onCancel}
      presentationStyle="fullScreen"
    >
      <ScanExperience
        scope={scope}
        initialRoom={{ id: roomId, name: roomName, buildingName: '' }}
        onRead={onRead}
        onCancel={onCancel}
      />
    </ScreenModal>
  );
}
