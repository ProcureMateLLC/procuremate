import { defaultScheduler } from '@tanstack/react-query';
import { act } from '@testing-library/react-native';

let notificationActs: Promise<void> = Promise.resolve();

export function notifyWithinAct(notify: () => void): void {
  notificationActs = notificationActs.then(async () => {
    await act(() => {
      notify();
    });
  });
}

export async function flushQueryNotificationActs(): Promise<void> {
  let drainedActs: Promise<void>;
  do {
    await schedulerBarrier();
    drainedActs = notificationActs;
    await drainedActs;
    await schedulerBarrier();
  } while (notificationActs !== drainedActs);
}

async function schedulerBarrier(): Promise<void> {
  await new Promise<void>((resolve) => {
    defaultScheduler(resolve);
  });
}
