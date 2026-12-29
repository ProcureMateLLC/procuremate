import { describe, expect, it } from 'vitest';
import {
  normalizeSelection,
  executableActions,
  chooseAction,
  requiredFileIntakeCapabilities,
} from '../file-actions';

describe('requiredFileIntakeCapabilities', () => {
  // file-intake declares `invoice.confirm`, but confirming it can reach
  // confirmAddInventory — so a user with invoice.confirm and no inventory.create
  // could stock items through it. The gate must follow what will actually be
  // written, not the tool's single declared capability.
  it('requires only invoice.confirm when nothing is stocked', () => {
    expect(requiredFileIntakeCapabilities(['create-invoice'])).toEqual(['invoice.confirm']);
  });

  it('also requires inventory.create when add-inventory is selected', () => {
    expect(requiredFileIntakeCapabilities(['create-invoice', 'add-inventory']).sort()).toEqual([
      'inventory.create',
      'invoice.confirm',
    ]);
  });

  // The subtle one: save-receipt applies inventory too (executableActions maps
  // it to applyInventory), and normalizeSelection strips a sibling
  // 'add-inventory' from the selection. Keying the gate off the raw selection
  // would therefore miss the write entirely.
  it('requires inventory.create for save-receipt, which stocks items implicitly', () => {
    expect(normalizeSelection(['save-receipt', 'add-inventory'])).toEqual(['save-receipt']);
    expect(requiredFileIntakeCapabilities(['save-receipt']).sort()).toEqual([
      'inventory.create',
      'invoice.confirm',
    ]);
  });

  it('still requires the base capability when the user ignores the file', () => {
    expect(requiredFileIntakeCapabilities(['ignore'])).toEqual(['invoice.confirm']);
  });

  it('never returns duplicates', () => {
    const caps = requiredFileIntakeCapabilities(['save-receipt', 'add-inventory']);
    expect(new Set(caps).size).toBe(caps.length);
  });
});

describe('normalizeSelection', () => {
  it('ignore is exclusive', () => {
    expect(normalizeSelection(['create-invoice', 'ignore'])).toEqual(['ignore']);
  });
  it('create-invoice and save-receipt are mutually exclusive (last wins)', () => {
    expect(normalizeSelection(['create-invoice', 'save-receipt'])).toEqual(['save-receipt']);
  });
  it('drops add-inventory when save-receipt is selected (receipt implies it)', () => {
    expect(normalizeSelection(['save-receipt', 'add-inventory'])).toEqual(['save-receipt']);
  });
  it('keeps create-invoice + add-inventory together', () => {
    expect(normalizeSelection(['create-invoice', 'add-inventory']).sort()).toEqual([
      'add-inventory',
      'create-invoice',
    ]);
  });
});

describe('chooseAction', () => {
  // The inventory card: ['add-inventory', 'ignore'] with add-inventory pre-selected.
  it('re-clicking the only chosen action keeps it selected (no empty / no Confirm-disable)', () => {
    expect(chooseAction(['add-inventory'], 'add-inventory')).toEqual(['add-inventory']);
  });
  it('switching from add-inventory to ignore selects only ignore', () => {
    expect(chooseAction(['add-inventory'], 'ignore')).toEqual(['ignore']);
  });
  it('switching back off ignore to add-inventory works in one click', () => {
    expect(chooseAction(['ignore'], 'add-inventory')).toEqual(['add-inventory']);
  });

  // The invoice card: create-invoice pre-selected, add-inventory as an add-on.
  it('adds add-inventory as a combinable add-on to create-invoice', () => {
    expect(chooseAction(['create-invoice'], 'add-inventory').sort()).toEqual([
      'add-inventory',
      'create-invoice',
    ]);
  });
  it('toggles add-inventory back off while a doc kind remains selected', () => {
    expect(chooseAction(['create-invoice', 'add-inventory'], 'add-inventory')).toEqual([
      'create-invoice',
    ]);
  });
  it('re-clicking the chosen doc kind keeps it (not a toggle-off)', () => {
    expect(chooseAction(['create-invoice'], 'create-invoice')).toEqual(['create-invoice']);
  });
  it('picking save-receipt drops the create-invoice sibling and the now-implied add-inventory', () => {
    expect(chooseAction(['create-invoice', 'add-inventory'], 'save-receipt')).toEqual([
      'save-receipt',
    ]);
  });
  it('clicking a productive action clears a pending ignore', () => {
    expect(chooseAction(['ignore'], 'create-invoice')).toEqual(['create-invoice']);
  });
});

describe('executableActions', () => {
  it('expands save-receipt to record + inventory side effects', () => {
    expect(executableActions(['save-receipt'])).toEqual({
      writeInvoiceKind: 'receipt',
      applyInventory: true,
    });
  });
  it('create-invoice + add-inventory records an invoice and applies inventory', () => {
    expect(executableActions(['create-invoice', 'add-inventory'])).toEqual({
      writeInvoiceKind: 'invoice',
      applyInventory: true,
    });
  });
  it('ignore does nothing', () => {
    expect(executableActions(['ignore'])).toEqual({
      writeInvoiceKind: null,
      applyInventory: false,
    });
  });
});
