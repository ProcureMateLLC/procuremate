export const ACTION_LABELS: Record<string, string> = {
  org_settings_updated: 'Updated organization settings',
  monitoring_paused: 'Paused monitoring',
  monitoring_resumed: 'Resumed monitoring',
  ai_model_tier_changed: 'Changed AI model',
  notification_prefs_updated: 'Updated notification preferences',
  team_member_invited: 'Invited team member',
  team_member_removed: 'Removed team member',
  team_role_changed: 'Changed team member role',
  camera_added: 'Added a camera',
  camera_deleted: 'Deleted a camera',
  camera_removed: 'Removed a camera',
  zone_added: 'Added a zone',
  zone_deleted: 'Removed a zone',
  inventory_item_deleted: 'Deleted an inventory item',
  bulk_inventory_action: 'Bulk inventory action',
  invoice_uploaded: 'Uploaded an invoice',
  review_event_decided: 'Reviewed a camera event',
  building_created: 'Added a location',
  building_renamed: 'Renamed a location',
  building_deleted: 'Deleted a location',
  room_created: 'Added a room',
  room_renamed: 'Renamed a room',
  room_deleted: 'Deleted a room',
  room_moved: 'Moved a room to another location',
  room_camera_set: 'Changed a room camera',
};

export const ACTION_CATEGORIES: { id: string; label: string; actions: string[] }[] = [
  {
    id: 'team',
    label: 'Team',
    actions: ['team_member_invited', 'team_member_removed', 'team_role_changed'],
  },
  {
    id: 'cameras',
    label: 'Cameras',
    actions: ['camera_added', 'camera_deleted', 'camera_removed', 'zone_added', 'zone_deleted'],
  },
  {
    id: 'locations',
    label: 'Locations',
    actions: [
      'building_created',
      'building_renamed',
      'building_deleted',
      'room_created',
      'room_renamed',
      'room_deleted',
      'room_moved',
      'room_camera_set',
    ],
  },
  {
    id: 'settings',
    label: 'Settings',
    actions: [
      'org_settings_updated',
      'monitoring_paused',
      'monitoring_resumed',
      'ai_model_tier_changed',
      'notification_prefs_updated',
    ],
  },
  {
    id: 'inventory',
    label: 'Inventory',
    actions: ['inventory_item_deleted', 'bulk_inventory_action'],
  },
  {
    id: 'activity',
    label: 'Activity',
    actions: ['invoice_uploaded', 'review_event_decided'],
  },
];

// Humanize an action for display. Falls back to friendly verbs for the
// low-level audit verbs (insert / update / soft_delete) so backend
// terminology never reaches the user.
export function actionLabel(action: string, targetType: string | null): string {
  if (action === 'update' && targetType === 'room_qr') return 'Updated a room QR code';
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  const noun = targetType ? targetType.replace(/_/g, ' ') : 'a record';
  if (action === 'insert') return `Added ${noun}`;
  if (action === 'update') return `Updated ${noun}`;
  if (action === 'soft_delete') return `Removed ${noun}`;
  const words = action.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// A friendly grouping label for the pill, so raw enum names like
// "camera_deleted" or "insert" are never shown as a badge.
export function categoryLabel(action: string): string {
  const cat = ACTION_CATEGORIES.find((c) => c.actions.includes(action));
  return cat?.label ?? 'Activity';
}

export function isDestructive(action: string): boolean {
  return (
    action === 'team_member_removed' ||
    action === 'camera_deleted' ||
    action === 'camera_removed' ||
    action === 'zone_deleted' ||
    action === 'inventory_item_deleted' ||
    action === 'monitoring_paused' ||
    action === 'building_deleted' ||
    action === 'room_deleted'
  );
}

export function summarizeMetadata(meta: Record<string, unknown>): string {
  return (
    Object.entries(meta)
      .map(([k, v]) => [k, formatValue(v)] as const)
      // Drop empty + non-scalar values so raw JSON braces never reach the user.
      .filter(([, v]) => v !== '')
      .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`)
      .join(' · ')
  );
}

// Render only scalar metadata values. Objects/arrays are skipped (return '')
// rather than JSON.stringified, so backend payloads never show as raw JSON.
function formatValue(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

/** Collapse adjacent identical events; keep the newest row as the representative. */
export function groupAuditRows<
  Row extends {
    action: string;
    actor_email: string | null;
    target_type: string | null;
    target_id: string | null;
  },
>(rows: readonly Row[]): { row: Row; count: number }[] {
  const groups: { row: Row; count: number }[] = [];
  for (const row of rows) {
    const previous = groups[groups.length - 1];
    if (
      previous?.row.action === row.action &&
      previous.row.actor_email === row.actor_email &&
      previous.row.target_type === row.target_type &&
      previous.row.target_id === row.target_id
    ) {
      previous.count += 1;
    } else {
      groups.push({ row, count: 1 });
    }
  }
  return groups;
}
