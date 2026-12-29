import type {
  MobileInvoiceApproveResult,
  MobileInvoiceDetail,
  MobileInvoiceDetailLine,
} from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import { approveInvoice, loadInvoiceDetail, rejectInvoice } from '../../lib/api/invoices';
import { parseRouteUuid } from '../../lib/navigation/route-id';
import {
  mobileInvalidationPlan,
  type MobileInvalidationAction,
} from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import type { StatusKind } from '../../theme/tokens';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  approveLines,
  canApprove,
  initialMappings,
  unmatchedCount,
  type LineMapping,
} from './line-mapping';
import { MatchLineSheet, type MatchSheetMode } from './match-line-sheet';
import {
  formatInvoiceAmount,
  formatInvoiceDate,
  invoiceLifecyclePresentation,
  invoicePrimaryAction,
} from './presentation';

/**
 * The receipt that says the stock landed but the invoice did not close. It is
 * not an error the person can retry away — a second Apply would stock it twice.
 */
const STOCKED_WITHOUT_CLOSE_NOTICE =
  'The stock was added, but this invoice could not be closed. Check it in Invoices before applying again.';

type InvoiceDecisions = Readonly<{
  onApprove?: typeof approveInvoice;
  onReject?: typeof rejectInvoice;
}>;

export function InvoiceDetailScreen({
  bootstrap,
  invoiceId,
  onApprove = approveInvoice,
  onBack,
  onReject = rejectInvoice,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  invoiceId: string | string[] | undefined;
  onBack: () => void;
}> &
  InvoiceDecisions) {
  const parsed = parseRouteUuid(invoiceId);
  if (parsed === null) return <InvalidInvoice onBack={onBack} />;
  return (
    <ValidInvoice
      bootstrap={bootstrap}
      invoiceId={parsed}
      onApprove={onApprove}
      onBack={onBack}
      onReject={onReject}
    />
  );
}

function ValidInvoice({
  bootstrap,
  invoiceId,
  onApprove = approveInvoice,
  onBack,
  onReject = rejectInvoice,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  invoiceId: string;
  onBack: () => void;
}> &
  InvoiceDecisions) {
  const queryClient = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const query = useQuery({
    queryKey: mobileProductQueryKey(scope, 'invoice', invoiceId),
    queryFn: ({ signal }) => loadInvoiceDetail(invoiceId, { signal }),
  });
  const retry = () => void query.refetch();
  const invalidate = (action: MobileInvalidationAction) =>
    Promise.all(
      mobileInvalidationPlan(scope, action).map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );

  if (query.data === undefined) {
    if (query.isPending) return <Loading onBack={onBack} />;
    return <Failure error={query.error} onBack={onBack} onRetry={retry} />;
  }

  return (
    <InvoiceDetailContent
      bootstrap={bootstrap}
      detail={query.data}
      error={query.isError ? query.error : null}
      invalidate={invalidate}
      // A background refetch must never wipe the mappings the person is part
      // way through; only a different invoice or a fresh extraction starts over.
      key={`${query.data.invoice.id}:${query.data.extractedAt ?? 'none'}`}
      onApprove={onApprove}
      onBack={onBack}
      onReject={onReject}
      onRetry={retry}
    />
  );
}

function InvoiceDetailContent({
  bootstrap,
  detail,
  error,
  invalidate,
  onApprove,
  onBack,
  onReject,
  onRetry,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  detail: MobileInvoiceDetail;
  error: unknown;
  invalidate: (action: MobileInvalidationAction) => Promise<unknown>;
  onApprove: typeof approveInvoice;
  onBack: () => void;
  onReject: typeof rejectInvoice;
  onRetry: () => void;
}>) {
  const theme = useAppTheme();
  const invoice = detail.invoice;
  const lifecycle = invoiceLifecyclePresentation(invoice);
  const [mappings, setMappings] = useState<LineMapping[]>(() => initialMappings(detail.lines));
  const [openSheet, setOpenSheet] = useState<{ index: number; mode: MatchSheetMode } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [applied, setApplied] = useState<MobileInvoiceApproveResult | null>(null);
  const [confirmingClose, setConfirmingClose] = useState(false);
  // The seam's "stock landed, status flip failed" outcome. Approving again
  // would stock the invoice a second time, so Apply is withdrawn for the rest
  // of this mount and the person is sent to check the invoice instead.
  const [stockedWithoutClose, setStockedWithoutClose] = useState(false);
  const [applying, setApplying] = useState(false);
  const [closing, setClosing] = useState(false);
  // Held across a failed attempt so a retry replays the same approval, rotated
  // once the server has spent it — a receipt, even one that stocked nothing.
  const approveKey = useRef(mintApproveKey());
  const canDecide =
    bootstrap.capabilities.invoice_approval &&
    bootstrap.role !== 'staff' &&
    invoice.reviewStatus === 'pending' &&
    invoice.ocrStatus === 'complete';
  const deciding = canDecide && applied === null && !stockedWithoutClose;
  const stillUnmatched = unmatchedCount(mappings);
  const approvable = canApprove(mappings);

  function mapLine(index: number, mapping: LineMapping) {
    setMappings((current) => current.map((existing, at) => (at === index ? mapping : existing)));
    setOpenSheet(null);
    setNotice(null);
  }

  async function apply() {
    if (applying) return;
    setApplying(true);
    setNotice(null);
    try {
      const receipt = await onApprove({
        invoiceId: invoice.id,
        lines: approveLines(detail.lines, mappings),
        requestKey: approveKey.current,
      });
      approveKey.current = mintApproveKey();
      // Defence, not a live path: today's server only reports `unmatched` for a
      // `mode:'new'` line with no canonical, and `approveLines` always sends one
      // for a matched line. It stays so a server that starts reporting them
      // cannot silently swallow a line the person thought was filed.
      if (receipt.unmatched.length > 0) {
        setNotice(unmatchedNotice(receipt.unmatched));
        setMappings((current) =>
          current.map((mapping, index) => {
            const line = detail.lines[index];
            if (line === undefined || mapping.kind === 'unstockable') return mapping;
            return receipt.unmatched.includes(line.description) ? { kind: 'unmatched' } : mapping;
          }),
        );
        return;
      }
      // Stock went in but the invoice did not close. Reporting this as applied
      // would hide a still-pending invoice someone could approve a second time.
      if (!receipt.approved) {
        setNotice(STOCKED_WITHOUT_CLOSE_NOTICE);
        setStockedWithoutClose(true);
        setOpenSheet(null);
        await invalidate('invoice');
        return;
      }
      setApplied(receipt);
      setOpenSheet(null);
      await invalidate('invoice');
    } catch (problem) {
      // Someone else decided this invoice, or the approval is already spent;
      // the server says which, and the refetch shows what actually happened.
      if (isApiProblem(problem) && problem.kind === 'conflict') {
        setNotice(problemMessage(problem) ?? 'Could not apply this invoice. Try again.');
        await invalidate('invoice');
        return;
      }
      setNotice('Could not apply this invoice. Try again.');
    } finally {
      setApplying(false);
    }
  }

  async function closeWithoutApplying() {
    if (closing) return;
    setClosing(true);
    setNotice(null);
    try {
      await onReject({ invoiceId: invoice.id });
      setConfirmingClose(false);
      await invalidate('invoice');
    } catch (problem) {
      // Someone else already decided this invoice; the refetch shows what they did.
      if (isApiProblem(problem) && problem.kind === 'conflict') {
        setConfirmingClose(false);
        await invalidate('invoice');
        return;
      }
      setNotice('Could not close this invoice. Try again.');
    } finally {
      setClosing(false);
    }
  }

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.xl }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.heading}>
          <Button label="Back" onPress={onBack} variant="quiet" />
          <View style={styles.titleRow}>
            <Text
              accessibilityRole="header"
              style={[theme.typography.title, styles.title, { color: theme.colors.text }]}
            >
              {invoice.vendorName}
            </Text>
            <StatusPill kind={lifecycle.kind} label={lifecycle.label} />
          </View>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            Invoice detail
          </Text>
        </View>

        {error !== null ? (
          <StatePanel
            actionLabel="Try again"
            description={problemMessage(error) ?? 'Showing the last invoice detail available.'}
            onAction={onRetry}
            title={isOffline(error) ? "You're offline" : 'Invoice may be out of date'}
            tone={isOffline(error) ? 'offline' : 'empty'}
          />
        ) : null}

        <View
          style={[
            styles.hero,
            {
              backgroundColor: theme.colors.navy,
              borderRadius: theme.radii.lg,
              padding: theme.spacing.xl,
            },
          ]}
        >
          <Text style={[theme.typography.caption, { color: theme.colors.aqua }]}>
            Recorded total
          </Text>
          <Text style={[theme.typography.display, { color: theme.colors.aqua }]}>
            {formatInvoiceAmount(invoice.totalAmount)}
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.onNavy }]}>
            No currency was recorded with this invoice.
          </Text>
        </View>

        <Card>
          <View style={styles.detailList}>
            <DetailLine
              label="Document"
              value={invoice.kind === 'receipt' ? 'Receipt' : 'Invoice'}
            />
            <DetailLine label="Invoice date" value={formatInvoiceDate(invoice.invoiceDate)} />
            <DetailLine label="Payment" value={invoice.paid ? 'Paid' : 'Unpaid'} />
            <DetailLine label="Inventory review" value={lifecycle.label} />
            <DetailLine label="Extracted lines" value={String(invoice.lineCount)} />
          </View>
        </Card>

        <View style={styles.section}>
          <Text
            style={[theme.typography.caption, styles.eyebrow, { color: theme.colors.textMuted }]}
          >
            Extracted lines
          </Text>
          {detail.lines.length === 0 ? (
            <StatePanel
              description="No item lines were available in the stored extraction."
              title="No readable lines"
            />
          ) : (
            detail.lines.map((line, index) => (
              <View key={`${line.description}-${index}`} style={styles.section}>
                <InvoiceLineCard
                  canDecide={deciding}
                  line={line}
                  mapping={mappings[index] ?? { kind: 'unmatched' }}
                  onAddProduct={() => setOpenSheet({ index, mode: 'add' })}
                  onFindProduct={() => setOpenSheet({ index, mode: 'search' })}
                />
                {openSheet !== null && openSheet.index === index ? (
                  <MatchLineSheet
                    bootstrap={bootstrap}
                    description={line.description}
                    mode={openSheet.mode}
                    onCancel={() => setOpenSheet(null)}
                    onMapped={(mapping) => mapLine(index, mapping)}
                    onProductAdded={() => invalidate('inventory')}
                  />
                ) : null}
              </View>
            ))
          )}
        </View>

        {detail.omittedLineCount === 0 ? null : (
          <StatePanel
            description="The stored extraction kept only its strongest lines; the totals above still cover the whole invoice."
            title={`${detail.omittedLineCount} ${detail.omittedLineCount === 1 ? 'line could' : 'lines could'} not be read`}
            tone="empty"
          />
        )}

        {applied !== null ? (
          <StatePanel
            announce
            description={`${applied.linesStocked} ${applied.linesStocked === 1 ? 'line' : 'lines'} added to stock`}
            title="Invoice applied"
            tone="success"
          />
        ) : stockedWithoutClose ? (
          <StatePanel
            announce
            description={STOCKED_WITHOUT_CLOSE_NOTICE}
            title="Stock added, invoice still open"
            tone="error"
          />
        ) : canDecide ? (
          <Card>
            <View style={styles.nextAction}>
              <Text
                style={[
                  theme.typography.caption,
                  styles.eyebrow,
                  { color: theme.colors.textMuted },
                ]}
              >
                Finish this invoice
              </Text>
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {stillUnmatched > 0
                  ? `${stillUnmatched} ${stillUnmatched === 1 ? 'line still needs' : 'lines still need'} a product`
                  : approvable
                    ? 'Every line is pointed at a product.'
                    : 'No line here can be added to stock. Close the invoice instead.'}
              </Text>
              {notice === null ? null : (
                <Text
                  accessibilityRole="alert"
                  style={[theme.typography.body, { color: theme.colors.critical }]}
                >
                  {notice}
                </Text>
              )}
              <Button
                disabled={!approvable || applying}
                label="Apply to stock"
                loading={applying}
                loadingLabel="Applying to stock"
                onPress={() => void apply()}
              />
              {confirmingClose ? (
                <View style={styles.nextAction}>
                  <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                    Close this invoice? Its lines will not be added to stock.
                  </Text>
                  <Button
                    label="Close invoice"
                    loading={closing}
                    loadingLabel="Closing invoice"
                    onPress={() => void closeWithoutApplying()}
                    variant="secondary"
                  />
                  <Button
                    label="Keep it"
                    onPress={() => setConfirmingClose(false)}
                    variant="quiet"
                  />
                </View>
              ) : (
                <Button
                  label="Close without applying"
                  onPress={() => setConfirmingClose(true)}
                  variant="quiet"
                />
              )}
            </View>
          </Card>
        ) : (
          <Card>
            <View style={styles.nextAction}>
              <Text
                style={[
                  theme.typography.caption,
                  styles.eyebrow,
                  { color: theme.colors.textMuted },
                ]}
              >
                Next step
              </Text>
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {invoicePrimaryAction(invoice)}
              </Text>
            </View>
          </Card>
        )}
      </ScrollView>
    </AppScreen>
  );
}

function InvoiceLineCard({
  canDecide,
  line,
  mapping,
  onAddProduct,
  onFindProduct,
}: Readonly<{
  canDecide: boolean;
  line: MobileInvoiceDetailLine;
  mapping: LineMapping;
  onAddProduct: () => void;
  onFindProduct: () => void;
}>) {
  const theme = useAppTheme();
  const quantity = formatQuantity(line.quantity);
  const detail =
    line.unitPrice === null
      ? `${quantity} quantity`
      : `${quantity} × ${formatInvoiceAmount(line.unitPrice)}`;
  const state = mappingPresentation(mapping);
  return (
    <Card>
      <View style={styles.lineRow}>
        <View style={styles.lineCopy}>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            {line.description}
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {detail}
          </Text>
          <StatusPill kind={state.kind} label={state.label} />
        </View>
        {line.amount === null ? null : (
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            {formatInvoiceAmount(line.amount)}
          </Text>
        )}
      </View>
      {canDecide && mapping.kind === 'unmatched' ? (
        <View style={styles.lineActions}>
          <Button label="Find product" onPress={onFindProduct} variant="secondary" />
          <Button label="Add as new product" onPress={onAddProduct} variant="quiet" />
        </View>
      ) : null}
      {canDecide && mapping.kind === 'existing' ? (
        <View style={styles.lineActions}>
          <Button label="Change" onPress={onFindProduct} variant="quiet" />
        </View>
      ) : null}
    </Card>
  );
}

function mappingPresentation(mapping: LineMapping): { kind: StatusKind; label: string } {
  switch (mapping.kind) {
    case 'matched':
      return { kind: 'healthy', label: 'Matched' };
    case 'existing':
      return { kind: 'healthy', label: mapping.productName };
    case 'unstockable':
      return { kind: 'neutral', label: "Can't be stocked (needs a whole number)" };
    case 'unmatched':
      return { kind: 'review', label: 'Needs a product' };
  }
}

/** One name reads "no longer matches"; several read "no longer match". */
function unmatchedNotice(names: readonly string[]): string {
  const verb = names.length === 1 ? 'no longer matches' : 'no longer match';
  return `${names.join(', ')} ${verb} a product. Point it at one and try again.`;
}

function mintApproveKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `invoice-approve-${globalThis.crypto.randomUUID()}`;
  }
  return `invoice-approve-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function DetailLine({ label, value }: Readonly<{ label: string; value: string }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.detailLine}>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>{label}</Text>
      <Text style={[theme.typography.bodyStrong, styles.detailValue, { color: theme.colors.text }]}>
        {value}
      </Text>
    </View>
  );
}

function InvalidInvoice({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          description="This invoice link is invalid. Return to Invoices and choose it again."
          title="Invalid invoice link"
        />
      </View>
    </AppScreen>
  );
}

function Loading({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View accessibilityLabel="Loading invoice detail" accessibilityRole="progressbar">
          <Text style={[theme.typography.title, { color: theme.colors.text }]}>
            Loading invoice
          </Text>
        </View>
      </View>
    </AppScreen>
  );
}

function Failure({
  error,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; onBack: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  const notFound = isApiProblem(error) && error.kind === 'not_found';
  const offline = isOffline(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel={notFound ? undefined : 'Try again'}
          description={
            notFound
              ? 'This invoice is unavailable or is not visible in your current workspace.'
              : offline
                ? 'Connect to the internet to load this invoice.'
                : (problemMessage(error) ?? 'ProcureMate could not load this invoice.')
          }
          onAction={notFound ? undefined : onRetry}
          title={
            notFound ? 'Invoice not found' : offline ? "You're offline" : 'Invoice could not load'
          }
          tone={notFound ? 'empty' : offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function formatQuantity(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  centered: { flex: 1, justifyContent: 'center' },
  detailLine: { flexDirection: 'row', gap: 16, justifyContent: 'space-between' },
  detailList: { gap: 16 },
  detailValue: { flex: 1, textAlign: 'right' },
  eyebrow: { letterSpacing: 1.1, textTransform: 'uppercase' },
  heading: { gap: 4 },
  hero: { gap: 6 },
  lineActions: { gap: 8 },
  lineCopy: { flex: 1, gap: 2 },
  lineRow: { alignItems: 'center', flexDirection: 'row', gap: 12 },
  nextAction: { gap: 12 },
  section: { gap: 12 },
  title: { flex: 1 },
  titleRow: { alignItems: 'center', flexDirection: 'row', gap: 12 },
});
