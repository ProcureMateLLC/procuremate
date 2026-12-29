export async function finalizeOnboardingSuccess(
  clearDraft: () => Promise<void>,
  refreshBootstrap: () => void,
): Promise<void> {
  try {
    await clearDraft();
  } catch {
    // The server transaction already succeeded. Local cleanup is best-effort.
  } finally {
    refreshBootstrap();
  }
}
