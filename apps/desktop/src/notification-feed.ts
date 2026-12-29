import { resolveAppDeepLink } from './security';

export interface DesktopNotice {
  title: string;
  href: string;
}

/** One bounded, process-local baseline survives route changes without replaying old alerts. */
export class DesktopNotificationFeed {
  private scope: string | null = null;
  private seen = new Set<string>();

  constructor(private readonly appOrigin: string) {}

  isCurrent(scope: string): boolean {
    return this.scope === scope;
  }

  clear(): void {
    this.scope = null;
    this.seen.clear();
  }

  update(scope: unknown, input: unknown): DesktopNotice | null {
    if (
      typeof scope !== 'string' ||
      !scope ||
      scope.length > 200 ||
      !Array.isArray(input) ||
      input.length > 40
    ) {
      throw new TypeError('Invalid notification feed');
    }
    const items = input.map((value: unknown) => {
      if (!value || typeof value !== 'object') throw new TypeError('Invalid notification');
      const row = value as Record<string, unknown>;
      if (
        typeof row.id !== 'string' ||
        !row.id ||
        row.id.length > 200 ||
        typeof row.title !== 'string' ||
        !row.title ||
        row.title.length > 500 ||
        typeof row.href !== 'string' ||
        row.href.length > 2000 ||
        (row.readAt !== null && typeof row.readAt !== 'string')
      ) {
        throw new TypeError('Invalid notification');
      }
      const href = resolveAppDeepLink(
        `procuremate://open?path=${encodeURIComponent(row.href)}`,
        this.appOrigin,
        'procuremate',
      );
      if (!href) throw new TypeError('Invalid notification destination');
      return { id: row.id, title: row.title, href, unread: row.readAt === null };
    });
    const first = scope !== this.scope;
    if (first) this.clear();
    this.scope = scope;
    const fresh = items.filter((item) => item.unread && !this.seen.has(item.id));
    for (const item of items) this.seen.add(item.id);
    while (this.seen.size > 500) this.seen.delete(this.seen.values().next().value!);
    if (first || !fresh[0]) return null;
    return {
      title: fresh.length === 1 ? fresh[0].title : `${fresh.length} new notifications`,
      href: fresh[0].href,
    };
  }
}
