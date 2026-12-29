/** The shared audit presentation, filtered and grouped on the server. */
export interface MobileAuditRow {
  id: string;
  label: string;
  category: string;
  actorEmail: string | null;
  targetType: string | null;
  occurredAt: string;
  detail: string | null;
  count: number;
  destructive: boolean;
}

export interface MobileAuditPage {
  rows: MobileAuditRow[];
  actors: string[];
  categories: { id: string; label: string }[];
  nextCursor: string | null;
}
