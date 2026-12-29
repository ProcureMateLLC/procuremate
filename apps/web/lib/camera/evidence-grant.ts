/** A camera relink can identify the successor of a revoked Helper in the same org. */
export function evidenceGrantAgentId(input: {
  resultAgentId: string;
  resultAgentStatus: string | null;
  cameraAgentId: string | null;
  cameraAgentStatus: string | null;
}): string {
  return input.resultAgentStatus === 'revoked' &&
    input.cameraAgentId !== null &&
    input.cameraAgentId !== input.resultAgentId &&
    input.cameraAgentStatus !== null &&
    input.cameraAgentStatus !== 'revoked'
    ? input.cameraAgentId
    : input.resultAgentId;
}
