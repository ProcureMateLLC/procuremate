import type { MobileInvoiceExtraction, MobileInvoiceFileResult } from '@procuremate/shared-types';
import { useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import {
  extractInvoiceFile,
  fileInvoice,
  pickInvoiceDocument,
  pickInvoicePhoto,
} from '../../lib/api/invoice-intake';
import { getConnectivity } from '../../lib/device/network';
import type { InvoiceQueue, InvoiceQueueRecord } from '../../lib/offline/invoice-queue';
import { getRuntimeInvoiceQueue } from '../../lib/offline/runtime-invoice-queue';
import type { MobileProductQueryScope } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatInvoiceAmount, formatInvoiceDate } from './presentation';

type IntakeSource = 'photo' | 'document';

function createInvoiceKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `invoice-${globalThis.crypto.randomUUID()}`;
  }
  return `invoice-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function messageFor(error: unknown): string {
  if (isApiProblem(error)) return error.message;
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return 'That file could not be read. Try again.';
}

/**
 * Captures an invoice natively — a photo of a receipt or a PDF from the device —
 * reads it, and files it.
 *
 * Filing stocks the lines only when every one of them matches a product, which
 * is the shared engine's all-or-nothing rule. When some lines cannot be matched
 * the invoice is still recorded with its amounts, and the way forward is the
 * invoice detail screen, where the unmatched lines can be matched to a
 * product — never a re-photograph, which would silently file a duplicate
 * invoice. There is no web continuation to hand off to — the web invoice
 * pages were deleted; the handheld is the only invoice client.
 */
export function InvoiceIntakeCard({
  onFile = fileInvoice,
  onOpenInvoice,
  queue,
  scope,
}: Readonly<{
  onFile?: typeof fileInvoice;
  onOpenInvoice?: (invoiceId: string) => void;
  queue?: InvoiceQueue;
  scope?: MobileProductQueryScope;
}>) {
  const theme = useAppTheme();
  const [busy, setBusy] = useState<IntakeSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState<MobileInvoiceExtraction | null>(null);
  const [filing, setFiling] = useState(false);
  const [filed, setFiled] = useState<MobileInvoiceFileResult | null>(null);
  const [queuedRecords, setQueuedRecords] = useState<readonly InvoiceQueueRecord[]>([]);
  const activeQueue = useMemo(
    () => (scope === undefined ? null : (queue ?? getRuntimeInvoiceQueue())),
    [queue, scope],
  );
  const queuedRecord =
    queuedRecords.find((record) => record.extraction !== null) ?? queuedRecords[0] ?? null;
  const currentReading = queuedRecord?.extraction ?? reading;
  // One key per reading, so a retry after a lost response is the SAME invoice.
  const requestKey = useRef<string>(createInvoiceKey());

  useEffect(() => {
    if (activeQueue === null || scope === undefined) return;
    let active = true;
    const subscription = activeQueue.subscribe(scope, (records) => {
      if (active) setQueuedRecords(records);
    });
    void activeQueue.inspect(scope).then((records) => {
      if (active) setQueuedRecords(records);
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, [activeQueue, scope]);

  const run = async (source: IntakeSource) => {
    setBusy(source);
    setError(null);
    try {
      const picked = source === 'photo' ? await pickInvoicePhoto() : await pickInvoiceDocument();
      if (picked.status === 'cancelled') return;
      if (activeQueue !== null && scope !== undefined) {
        const queued = await activeQueue.enqueue({ file: picked.file, scope, source });
        requestKey.current = `invoice-${queued.id}`;
        setFiled(null);
        setReading(null);
        const connectivity = await getConnectivity();
        await activeQueue.processDue(scope, connectivity.status);
        return;
      }
      const extraction = await extractInvoiceFile(picked.file);
      requestKey.current = createInvoiceKey();
      setFiled(null);
      setReading(extraction);
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(null);
    }
  };

  const startOver = async () => {
    if (queuedRecord !== null && activeQueue !== null && scope !== undefined) {
      await activeQueue.discard(scope, queuedRecord.id);
    }
    setReading(null);
    setFiled(null);
    setError(null);
  };

  const file = async () => {
    if (currentReading === null || filing) return;
    setFiling(true);
    setError(null);
    try {
      const result = await onFile({ extraction: currentReading, requestKey: requestKey.current });
      if (queuedRecord !== null && activeQueue !== null && scope !== undefined) {
        await activeQueue.complete(scope, queuedRecord.id);
      }
      setFiled(result);
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setFiling(false);
    }
  };

  if (filed !== null) {
    const stocked = filed.linesStocked;
    const missing = filed.unmatched.length;
    return (
      <Card>
        <StatePanel
          description={
            filed.approved
              ? `Recorded, and ${stocked} line${stocked === 1 ? '' : 's'} added to stock.`
              : `Recorded. ${missing} line${missing === 1 ? '' : 's'} could not be matched to a product, so no stock was added yet: ${filed.unmatched.join(', ')}. Match ${missing === 1 ? 'it' : 'them'} on the invoice to stock it.`
          }
          title={
            filed.approved
              ? 'Invoice filed'
              : `Recorded — ${missing} line${missing === 1 ? '' : 's'} need${missing === 1 ? 's' : ''} a product`
          }
          tone={filed.approved ? 'success' : 'empty'}
        />
        <View style={styles.actions}>
          {!filed.approved && onOpenInvoice !== undefined ? (
            <Button
              label={`Match ${missing} line${missing === 1 ? '' : 's'}`}
              onPress={() => onOpenInvoice(filed.invoiceId)}
            />
          ) : null}
          <Button label="Read another" onPress={() => void startOver()} variant="secondary" />
        </View>
      </Card>
    );
  }

  if (queuedRecord !== null && currentReading === null) {
    const failed = queuedRecord.status === 'failed';
    const waitingCount = queuedRecords.length;
    return (
      <Card>
        <StatePanel
          announce
          description={
            failed
              ? 'The saved file is still on this device. Try reading it again when the connection is steady.'
              : queuedRecord.status === 'extracting'
                ? 'ProcureMate is securely uploading and reading the saved file.'
                : `It will upload and be read automatically when this device is online.${waitingCount > 1 ? ` ${waitingCount} invoices are waiting.` : ''}`
          }
          title={failed ? 'Invoice still waiting' : 'Invoice saved for upload'}
          tone={failed ? 'error' : 'offline'}
        />
        <View style={styles.actions}>
          {failed && activeQueue !== null && scope !== undefined ? (
            <Button
              label="Try reading again"
              onPress={() => void activeQueue.retry(scope, queuedRecord.id)}
            />
          ) : null}
          <Button
            label="Discard saved invoice"
            onPress={() => void startOver()}
            variant="secondary"
          />
        </View>
      </Card>
    );
  }

  if (currentReading !== null) {
    return (
      <Card>
        <Text style={[theme.typography.title, { color: theme.colors.text }]}>
          {currentReading.vendorName ?? 'Vendor not readable'}
        </Text>
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          {formatInvoiceAmount(currentReading.totalAmount)} ·{' '}
          {formatInvoiceDate(currentReading.invoiceDate)} · {currentReading.lineCount} line
          {currentReading.lineCount === 1 ? '' : 's'}
        </Text>

        {error !== null ? (
          <StatePanel
            announce
            description={error}
            title="That invoice was not filed"
            tone="error"
          />
        ) : null}

        {!currentReading.reconciled ? (
          <StatePanel
            description="The line items did not add up to the stated total, so this one needs a closer look before it is filed."
            title="Check this reading"
            tone="empty"
          />
        ) : null}

        <View style={styles.actions}>
          <Button
            disabled={filing}
            label={filing ? 'Filing…' : 'File this invoice'}
            onPress={() => void file()}
          />
          <Button
            disabled={filing}
            label="Read another"
            onPress={() => void startOver()}
            variant="secondary"
          />
        </View>
      </Card>
    );
  }

  return (
    <Card>
      <Text style={[theme.typography.title, { color: theme.colors.text }]}>Add an invoice</Text>
      <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
        Photograph a receipt or pick a PDF and ProcureMate will read it.
      </Text>

      {error !== null ? (
        <StatePanel announce description={error} title="That file was not read" tone="error" />
      ) : null}

      <View style={styles.actions}>
        <Button
          disabled={busy !== null}
          label="Photograph a receipt"
          loading={busy === 'photo'}
          loadingLabel="Reading"
          onPress={() => void run('photo')}
        />
        <Button
          disabled={busy !== null}
          label="Choose a file"
          loading={busy === 'document'}
          loadingLabel="Reading"
          onPress={() => void run('document')}
          variant="secondary"
        />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
});
