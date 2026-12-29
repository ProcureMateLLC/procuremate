import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileReportCard,
  type MobileReportsPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import * as ReactNative from 'react-native';
import { StyleSheet } from 'react-native';

import { loadReports } from '../../../lib/api/reports';
import { mobileProductQueryKey } from '../../../lib/query/query-key';
import { getPalette } from '../../../theme/tokens';
import { AppThemeProvider } from '../../../theme/use-app-theme';
import { ReportDetailScreen } from '../report-detail-screen';
import { SeriesChart } from '../report-card';
import { ReportsScreen } from '../reports-screen';

jest.mock('../../../lib/api/reports', () => ({
  ...jest.requireActual('../../../lib/api/reports'),
  loadReports: jest.fn(),
}));

const loadReportsMock = jest.mocked(loadReports);
const testQueryClients = new Set<QueryClient>();

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'homeless_shelter' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-07-31T12:00:00.000Z',
} as const satisfies MobileBootstrap;

const cards: MobileReportCard[] = [
  {
    key: 'usage',
    title: 'Usage & consumption',
    metric: '120',
    unit: 'units',
    series: [10, 20, 30],
    seriesKind: 'line',
    trend: 'up',
    deltaLabel: '▲ 12%',
    deltaTone: 'aqua',
    takeaway: "You're using more gloves than usual.",
    accent: 'aqua',
  },
  {
    key: 'savings',
    title: 'Savings',
    metric: '$840',
    unit: null,
    series: [0],
    seriesKind: 'bar',
    trend: 'flat',
    deltaLabel: null,
    deltaTone: 'positive',
    takeaway: 'Verified from your invoices.',
    accent: 'teal',
  },
  {
    key: 'spend',
    title: 'Spend',
    metric: '$6.2k',
    unit: null,
    series: [0, 0, 0],
    seriesKind: 'area',
    trend: 'down',
    deltaLabel: '▼ 12%',
    deltaTone: 'positive',
    takeaway: 'Down 12% from last month.',
    accent: 'violet',
  },
  {
    key: 'suppliers',
    title: 'Supplier mix',
    metric: '4',
    unit: 'vendors',
    series: [],
    seriesKind: 'bar',
    trend: 'flat',
    deltaLabel: null,
    deltaTone: 'violet',
    takeaway: 'Acme is 45% of spend.',
    accent: 'violet',
  },
];

const reportsPage: MobileReportsPage = {
  summary: 'Usage is up while spend is down.',
  cards,
  truncated: false,
};

beforeEach(() => {
  loadReportsMock.mockReset();
});

afterEach(async () => {
  await cleanup();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('renders the server summary and every report kind with accessible values', async () => {
  loadReportsMock.mockResolvedValue(reportsPage);
  const onReportPress = jest.fn();

  await renderReports({ onReportPress });

  expect(await screen.findByText('Usage is up while spend is down.')).toBeTruthy();
  expect(
    screen.getByRole('button', {
      name: /Usage & consumption, 120 units, trend up, change ▲ 12%.*10, 20, 30/,
    }),
  ).toBeTruthy();
  expect(screen.getByText("You're using more gloves than usual.")).toBeTruthy();
  expect(screen.queryByRole('button', { name: /export/i })).toBeNull();

  await fireEvent.press(
    screen.getByRole('button', {
      name: /Usage & consumption, 120 units, trend up/,
    }),
  );
  expect(onReportPress).toHaveBeenCalledWith('usage');
  expect(loadReportsMock).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
});

it('renders empty, one-point, and all-zero series with finite native coordinates', async () => {
  await render(
    <>
      {cards.map((card) => (
        <SeriesChart key={card.key} card={card} />
      ))}
    </>,
  );
  const points = screen.queryAllByTestId(/^series-point-/);
  expect(points.length).toBeGreaterThan(0);
  for (const point of points) {
    expect(Number.isFinite(point.props.style.top)).toBe(true);
    expect(Number.isFinite(point.props.style.left)).toBe(true);
  }
  const zeroBar = screen.getByTestId('series-point-savings-0');
  expect(zeroBar.props.style).toMatchObject({ height: 0, top: 72 });
  const zeroAreaFills = screen.getAllByTestId(/^series-area-fill-spend-/, {
    includeHiddenElements: true,
  });
  expect(zeroAreaFills.map((fill) => fill.props.style.height)).toEqual([0, 0, 0]);
  expect(
    screen.getAllByTestId(/^series-point-spend-/).every((point) => point.props.style.top === 64),
  ).toBe(true);
  expect(screen.getByLabelText('No trend data for Supplier mix')).toBeTruthy();
});

it('validates report keys before starting any network request', async () => {
  await renderReportDetail('export');

  expect(screen.getByText('Report unavailable')).toBeTruthy();
  expect(loadReportsMock).not.toHaveBeenCalled();
});

it('reuses the exact user-and-organization scoped reports query for detail', async () => {
  loadReportsMock.mockResolvedValue(reportsPage);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const rendered = await render(
    <ReportsScreen bootstrap={bootstrap} onBack={jest.fn()} onReportPress={jest.fn()} />,
    { wrapper: Wrapper },
  );
  expect(await screen.findByText('Usage is up while spend is down.')).toBeTruthy();

  await rendered.rerender(
    <ReportDetailScreen bootstrap={bootstrap} onBack={jest.fn()} reportKey="usage" />,
  );

  expect(screen.getByText('Usage & consumption')).toBeTruthy();
  expect(screen.getByText('120')).toBeTruthy();
  expect(screen.getByText('units')).toBeTruthy();
  expect(screen.getByText('▲ 12%')).toBeTruthy();
  expect(screen.getByText('Trend: Up')).toBeTruthy();
  expect(screen.getByText("You're using more gloves than usual.")).toBeTruthy();
  expect(loadReportsMock).toHaveBeenCalledTimes(1);
  expect(
    queryClient.getQueryData(
      mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'reports'),
    ),
  ).toEqual(reportsPage);
});

it('distinguishes loading, empty, truncated, offline, and retry states', async () => {
  loadReportsMock.mockReturnValue(new Promise<MobileReportsPage>(() => undefined));
  const loading = await renderReports();
  expect(screen.getByLabelText('Loading reports')).toBeTruthy();
  await loading.unmount();

  loadReportsMock.mockResolvedValue({
    summary: 'No reporting activity yet.',
    cards: [],
    truncated: false,
  });
  const empty = await renderReports();
  expect(await screen.findByText('No reports yet')).toBeTruthy();
  await empty.unmount();

  loadReportsMock.mockResolvedValue({ ...reportsPage, truncated: true });
  const truncated = await renderReports();
  expect(await screen.findByText('Showing a bounded summary')).toBeTruthy();
  await truncated.unmount();

  loadReportsMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(reportsPage);
  await renderReports();
  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Usage is up while spend is down.')).toBeTruthy();
});

it('keeps retained report data visible with one retry when refresh fails', async () => {
  loadReportsMock
    .mockResolvedValueOnce(reportsPage)
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Reports unavailable' });
  const { queryClient } = await renderReports();
  expect(await screen.findByText('Usage is up while spend is down.')).toBeTruthy();

  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'reports'),
    });
  });

  expect(await screen.findByText('Reports may be out of date')).toBeTruthy();
  expect(screen.getByText('Reports unavailable')).toBeTruthy();
  expect(screen.getByText('Usage is up while spend is down.')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

it('keeps report rows and the detail summary readable in dark mode', async () => {
  jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark');
  loadReportsMock.mockResolvedValue(reportsPage);
  const rendered = await renderReports({ withThemeProvider: true });
  const summary = await screen.findByText('Usage is up while spend is down.');
  const summaryStyle = StyleSheet.flatten(summary.props.style);
  expect(summaryStyle.color).toBe(getPalette('dark').text);
  expect(contrastRatio(summaryStyle.color, getPalette('dark').canvas)).toBeGreaterThanOrEqual(4.5);
  await rendered.rerender(
    <ReportDetailScreen bootstrap={bootstrap} onBack={jest.fn()} reportKey="usage" />,
  );
  const metric = screen.getByText('120');
  const metricStyle = StyleSheet.flatten(metric.props.style);
  const metricBackground = StyleSheet.flatten(metric.parent?.parent?.props.style).backgroundColor;
  expect(metricStyle.color).toBe(getPalette('dark').text);
  expect(contrastRatio(metricStyle.color, metricBackground)).toBeGreaterThanOrEqual(4.5);
  await fireEvent.press(screen.getByRole('tab', { name: 'Changes' }));
  expect(screen.getByLabelText('Usage & consumption data point 1: 10')).toBeTruthy();
});

it('offers explicit back actions on reports and report detail', async () => {
  loadReportsMock.mockResolvedValue(reportsPage);
  const onReportsBack = jest.fn();
  const reports = await renderReports({ onBack: onReportsBack });
  await screen.findByText('Usage is up while spend is down.');
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(onReportsBack).toHaveBeenCalledTimes(1);
  await reports.unmount();

  const onDetailBack = jest.fn();
  await renderReportDetail('usage', onDetailBack);
  await screen.findByText('Usage & consumption');
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(onDetailBack).toHaveBeenCalledTimes(1);
});

type ReportsRenderOptions = Readonly<{
  onBack?: jest.Mock;
  onReportPress?: jest.Mock;
  withThemeProvider?: boolean;
}>;

async function renderReports({
  onBack = jest.fn(),
  onReportPress = jest.fn(),
  withThemeProvider = false,
}: ReportsRenderOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    const content = withThemeProvider ? (
      <AppThemeProvider
        preferences={{ colorMode: 'dark', reduceMotion: false, textSize: 'default' }}
      >
        {children}
      </AppThemeProvider>
    ) : (
      children
    );
    return <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>;
  }
  return {
    ...(await render(
      <ReportsScreen bootstrap={bootstrap} onBack={onBack} onReportPress={onReportPress} />,
      { wrapper: Wrapper },
    )),
    queryClient,
  };
}

async function renderReportDetail(
  reportKey: string | string[] | undefined,
  onBack: jest.Mock = jest.fn(),
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(
    <ReportDetailScreen bootstrap={bootstrap} onBack={onBack} reportKey={reportKey} />,
    {
      wrapper: Wrapper,
    },
  );
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const channels = hex
      .slice(1)
      .match(/.{2}/g)
      ?.map((part) => Number.parseInt(part, 16) / 255);
    if (channels === undefined || channels.length !== 3) throw new Error(`Invalid color: ${hex}`);
    const normalized = channels.map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    );
    const [red, green, blue] = normalized;
    if (red === undefined || green === undefined || blue === undefined) {
      throw new Error('Expected RGB channels');
    }
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  if (lighter === undefined || darker === undefined) throw new Error('Expected luminances');
  return (lighter + 0.05) / (darker + 0.05);
}
