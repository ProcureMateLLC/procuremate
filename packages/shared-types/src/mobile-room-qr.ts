export interface MobileRoomQr {
  roomId: string;
  roomName: string;
  url: string | null;
  enabled: boolean;
  /** Base64 SVG data URI, ready for the native image loader on either platform. */
  imageUri: string | null;
  /** Pass the observed revision unchanged; a stale write never replaces a newer code. */
  revision: string;
}

export interface MobileRoomQrUpdate {
  action: 'regenerate' | 'disable' | 'enable';
  expectedRevision: string;
}
