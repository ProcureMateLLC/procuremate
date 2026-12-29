'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { track } from '@/lib/analytics/track';
import {
  discoveryPage,
  discoveryTitle,
  type DiscoveryCursor,
  type DiscoveryItem,
  type DiscoverySnapshot,
} from '@/lib/buy/segmented-feed';

export function SegmentedFeed({
  snapshot,
  organizationId,
  query,
  excludedProductIds,
  hiddenProductIds,
  canSearchStores,
  onSearch,
  onRefresh,
}: {
  snapshot: DiscoverySnapshot;
  organizationId: string;
  query: string;
  excludedProductIds: readonly string[];
  hiddenProductIds: readonly string[];
  canSearchStores: boolean;
  onSearch: (item: DiscoveryItem) => void;
  onRefresh: () => void;
}) {
  const [clock, setClock] = useState(() => Date.parse(snapshot.checkedAt)),
    [pages, setPages] = useState<Record<string, number>>({});
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (snapshot.organizationId !== organizationId) return null;
  const excluded = new Set([...excludedProductIds, ...hiddenProductIds, ...hidden]);
  const current = Math.max(clock, Date.parse(snapshot.checkedAt));
  const record = (
    event: 'discovery_item_opened' | 'discovery_item_hidden' | 'discovery_evidence_opened',
    section: string,
    item: DiscoveryItem,
  ) => {
    track(event, {
      product_id: item.productId,
      section,
      ranking_version: snapshot.rankingVersion,
      ...(event === 'discovery_evidence_opened' && item.confirmedPurchaseId
        ? { confirmed_purchase_id: item.confirmedPurchaseId }
        : {}),
    });
  };
  return (
    <div className="space-y-4" aria-label="Optional product suggestions">
      {snapshot.unavailable.length > 0 && (
        <div role="status" className="pm-home-card">
          Some suggestions could not be refreshed.{' '}
          <Button variant="secondary" onClick={onRefresh}>
            Refresh suggestions
          </Button>
        </div>
      )}
      {snapshot.sections.map((section) => {
        const stale = Date.parse(section.expiresAt) <= current;
        const filtered = {
          ...section,
          items: section.items.filter(
            (item) =>
              !excluded.has(item.productId) &&
              item.displayName.toLowerCase().includes(query.trim().toLowerCase()),
          ),
        };
        if (!stale && !filtered.items.length) return null;
        const pageKey = section.id + ':' + section.version + ':' + query;
        const rows: DiscoveryItem[] = [];
        let cursor: DiscoveryCursor | null = null;
        if (!stale)
          for (let n = 0; n < (pages[pageKey] ?? 1); n++) {
            const page = discoveryPage(filtered, cursor);
            rows.push(...page.items);
            cursor = page.next;
            if (!cursor) break;
          }
        const title = discoveryTitle(section.id),
          heading = 'discovery-' + section.id;
        return (
          <section key={section.id} aria-labelledby={heading} className="space-y-3">
            <h2 id={heading} className="restock-empty-title">
              {title}
            </h2>
            {stale ? (
              <div role="status" className="pm-home-card">
                These suggestions need refreshing.{' '}
                <Button variant="secondary" onClick={onRefresh}>
                  Refresh {title.toLowerCase()}
                </Button>
              </div>
            ) : (
              <>
                <div className="restock-grid">
                  {rows.map((item) => (
                    <article key={item.productId} className="rcard" aria-label={item.displayName}>
                      <div className="rcard-body space-y-3">
                        <h3 className="rcard-name">{item.displayName}</h3>
                        <p className="text-body-sm">
                          <strong>{item.label}</strong>
                        </p>
                        <p className="text-body-sm">{item.explanation}</p>
                        <p className="rcard-novendor">
                          Current price, pack size and availability need checking. This is an
                          optional suggestion, not a low-stock alert.
                        </p>
                        {item.evidenceHref && (
                          <Link
                            href={item.evidenceHref}
                            className="rcard-compare"
                            onClick={() => record('discovery_evidence_opened', section.id, item)}
                          >
                            View team purchase history
                          </Link>
                        )}
                        {canSearchStores ? (
                          <Button
                            aria-label={'Search stores for ' + item.displayName}
                            onClick={() => {
                              record('discovery_item_opened', section.id, item);
                              onSearch(item);
                            }}
                          >
                            Search stores
                          </Button>
                        ) : item.inventoryItemId ? (
                          <Link
                            href={'/inventory/' + item.inventoryItemId}
                            className="rcard-compare"
                          >
                            View item
                          </Link>
                        ) : (
                          <p className="text-body-sm">
                            An owner or manager can compare stores for this product.
                          </p>
                        )}
                        <Button
                          variant="ghost"
                          onClick={() => {
                            setHidden((old) => new Set([...old, item.productId]));
                            record('discovery_item_hidden', section.id, item);
                          }}
                        >
                          Hide suggestion for now
                        </Button>
                      </div>
                    </article>
                  ))}
                </div>
                {filtered.items.length > 6 && (
                  <Button
                    variant="secondary"
                    aria-disabled={!cursor}
                    aria-label={(cursor ? 'Load more ' : 'All shown: ') + title.toLowerCase()}
                    onClick={() => {
                      if (!cursor) return;
                      setPages((old) => ({ ...old, [pageKey]: (old[pageKey] ?? 1) + 1 }));
                      track('discovery_more_loaded', {
                        section: section.id,
                        ranking_version: snapshot.rankingVersion,
                      });
                    }}
                  >
                    {cursor ? 'Load more' : 'All shown'}
                  </Button>
                )}
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}
