import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { InvoiceIntakeCard } from '../invoice-intake-card';

const mockPickPhoto = jest.fn();
const mockPickDocument = jest.fn();
const mockExtract = jest.fn();

jest.mock('../../../lib/api/invoice-intake', () => ({
  extractInvoiceFile: (...args: unknown[]) => mockExtract(...args),
  pickInvoiceDocument: () => mockPickDocument(),
  pickInvoicePhoto: () => mockPickPhoto(),
}));

const receipt = {
  uri: 'file:///receipt.jpg',
  name: 'receipt.jpg',
  mimeType: 'image/jpeg',
  size: undefined,
};

const reading = {
  vendorName: 'Restaurant Depot',
  invoiceDate: '2026-08-01',
  totalAmount: 412.5,
  lineCount: 7,
  confidence: 0.9,
  reconciled: true,
  filePath: 'org/org-1/1-receipt.jpg',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPickPhoto.mockResolvedValue({ status: 'selected', file: receipt });
  mockPickDocument.mockResolvedValue({ status: 'selected', file: receipt });
  mockExtract.mockResolvedValue(reading);
});

it('reads a photographed receipt and reports what it found', async () => {
  await render(<InvoiceIntakeCard />);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Photograph a receipt' }));
  });

  await waitFor(() => expect(screen.getByText('Restaurant Depot')).toBeTruthy());
  expect(mockExtract).toHaveBeenCalledWith(receipt);
  expect(screen.getByText(/7 lines/)).toBeTruthy();
});

it('files the invoice it read, under a key that survives a retry', async () => {
  const onFile = jest.fn().mockResolvedValue({
    invoiceId: '99999999-9999-4999-8999-999999999999',
    approved: true,
    linesStocked: 7,
    unmatched: [],
  });
  await render(<InvoiceIntakeCard onFile={onFile} />);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Photograph a receipt' }));
  });

  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'File this invoice' })).toBeTruthy(),
  );
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'File this invoice' }));
  });

  expect(onFile).toHaveBeenCalledWith({
    extraction: reading,
    requestKey: expect.stringMatching(/^invoice-/),
  });
  await waitFor(() => expect(screen.getByRole('header', { name: 'Invoice filed' })).toBeTruthy());
  expect(screen.getByText('Recorded, and 7 lines added to stock.')).toBeTruthy();
});

// Approval is all-or-nothing on matching, so a partly-matched invoice is
// recorded with its amounts and the person is sent straight to the invoice
// detail to match its lines — never back to re-photographing it, which would
// silently file a duplicate, and never at the deleted web invoice pages.
it('records an invoice whose lines did not all match and sends the person to match them', async () => {
  const invoiceId = '99999999-9999-4999-8999-999999999999';
  const onFile = jest.fn().mockResolvedValue({
    invoiceId,
    approved: false,
    linesStocked: 0,
    unmatched: ['Mystery box'],
  });
  const onOpenInvoice = jest.fn();
  await render(<InvoiceIntakeCard onFile={onFile} onOpenInvoice={onOpenInvoice} />);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Photograph a receipt' }));
  });
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'File this invoice' }));
  });

  await waitFor(() =>
    expect(screen.getByRole('header', { name: 'Recorded — 1 line needs a product' })).toBeTruthy(),
  );
  expect(screen.getByText(/Mystery box/)).toBeTruthy();
  expect(screen.getByText(/Match it on the invoice to stock it\./)).toBeTruthy();
  expect(screen.queryByText(/read the invoice again/)).toBeNull();
  expect(screen.queryByText(/from Track/)).toBeNull();
  expect(screen.queryByRole('button', { name: /web/i })).toBeNull();

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Match 1 line' }));
  });
  expect(onOpenInvoice).toHaveBeenCalledWith(invoiceId);
  expect(screen.getByRole('button', { name: 'Read another' })).toBeTruthy();
});

it('does not render a match button when no onOpenInvoice handler is given', async () => {
  const onFile = jest.fn().mockResolvedValue({
    invoiceId: '99999999-9999-4999-8999-999999999999',
    approved: false,
    linesStocked: 0,
    unmatched: ['Mystery box'],
  });
  await render(<InvoiceIntakeCard onFile={onFile} />);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Photograph a receipt' }));
  });
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'File this invoice' }));
  });

  await waitFor(() =>
    expect(screen.getByRole('header', { name: 'Recorded — 1 line needs a product' })).toBeTruthy(),
  );
  expect(screen.queryByRole('button', { name: 'Match 1 line' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Read another' })).toBeTruthy();
});

it('surfaces a filing failure without losing the reading', async () => {
  const onFile = jest.fn().mockRejectedValue(new Error('Network unavailable'));
  await render(<InvoiceIntakeCard onFile={onFile} />);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Photograph a receipt' }));
  });
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'File this invoice' }));
  });

  await waitFor(() =>
    expect(screen.getByRole('header', { name: 'That invoice was not filed' })).toBeTruthy(),
  );
  // The reading is still on screen and can be filed again.
  expect(screen.getByRole('button', { name: 'File this invoice' })).toBeTruthy();
});

it('flags a reading whose lines did not add up', async () => {
  mockExtract.mockResolvedValue({ ...reading, reconciled: false });
  await render(<InvoiceIntakeCard />);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Choose a file' }));
  });

  await waitFor(() =>
    expect(screen.getByRole('header', { name: 'Check this reading' })).toBeTruthy(),
  );
});

it('stays put when the picker is cancelled', async () => {
  mockPickPhoto.mockResolvedValue({ status: 'cancelled' });
  await render(<InvoiceIntakeCard />);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Photograph a receipt' }));
  });

  expect(mockExtract).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Photograph a receipt' })).toBeTruthy();
});

it('surfaces a failed read instead of pretending it worked', async () => {
  mockExtract.mockRejectedValue(new Error('That file was too large to read'));
  await render(<InvoiceIntakeCard />);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Photograph a receipt' }));
  });

  await waitFor(() =>
    expect(screen.getByRole('header', { name: 'That file was not read' })).toBeTruthy(),
  );
  expect(screen.getByText('That file was too large to read')).toBeTruthy();
});
