import { z } from 'zod';
import { apiRequest } from './client';

export const notificationRulesSchema = z.object({
  notify_low_stock: z.boolean(),
  notify_camera_offline: z.boolean(),
  notify_review_queue: z.boolean(),
  notify_daily_summary: z.boolean(),
});
export type NotificationRules = z.infer<typeof notificationRulesSchema>;
export function loadNotificationRules({ signal }: { signal?: AbortSignal } = {}) {
  return apiRequest('/api/mobile/notification-rules', notificationRulesSchema, { signal });
}
export function saveNotificationRules(body: NotificationRules) {
  return apiRequest('/api/mobile/notification-rules', notificationRulesSchema, {
    method: 'PATCH',
    body,
  });
}
