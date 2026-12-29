/** Time of a completed server read, used to distinguish refreshed camera payloads. */
export function cameraReadSnapshot(): number {
  return Date.now();
}
