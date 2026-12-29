import { act } from '@testing-library/react-native';

const virtualizedListBatchPeriodMs = 50;

export async function flushVirtualizedListBatches(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, virtualizedListBatchPeriodMs * 2));
  });
}
