import type { MobileInventoryItem, MobileItemDetail } from '@procuremate/shared-types';
import {
  changeSourceText,
  headline,
  subtitleParts,
  type TimelineEvent,
} from '@/lib/inventory/timeline';

interface MobileItemOffer {
  vendorName: string;
  unitPrice: number;
  sourceUrl: string | null;
}

interface BuildMobileItemDetailInput {
  item: MobileInventoryItem;
  timeline: readonly TimelineEvent[];
  bestOffer: MobileItemOffer | null;
}

const RECENT_ACTIVITY_LIMIT = 5;

export function buildMobileItemDetail(input: BuildMobileItemDetailInput): MobileItemDetail {
  return {
    item: input.item,
    recentActivity: input.timeline.slice(0, RECENT_ACTIVITY_LIMIT).map((event) => ({
      id: event.id,
      at: event.at,
      label: headline(event),
      detail: activityDetail(event, input.item.unit),
      undoable: event.undoable,
    })),
    bestOffer: input.bestOffer,
  };
}

function activityDetail(event: TimelineEvent, unit: string | null): string {
  const detail: string[] = [];
  if (event.delta !== 0) {
    detail.push(`${event.delta > 0 ? '+' : ''}${event.delta} ${unit ?? 'units'}`);
  }
  if (event.source) detail.push(changeSourceText(event.source, event.automatic));
  detail.push(...subtitleParts(event));
  return detail.join(' · ');
}
