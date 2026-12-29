import type { MobileReportsPage } from '@procuremate/shared-types';
import { buildHubSummary, buildReportCards, type HubInput } from '@/lib/reports/hub';

export function buildMobileReports(input: HubInput): MobileReportsPage {
  return {
    summary: buildHubSummary(input),
    truncated: input.truncated === true,
    cards: buildReportCards(input).map((card) => ({
      key: card.key,
      title: card.title,
      metric: card.metric,
      unit: card.unit ?? null,
      series: card.spark,
      seriesKind: card.sparkKind,
      trend: card.trend,
      deltaLabel: card.deltaLabel,
      deltaTone: card.deltaTone,
      takeaway: card.takeaway,
      accent: card.accent,
    })),
  };
}
