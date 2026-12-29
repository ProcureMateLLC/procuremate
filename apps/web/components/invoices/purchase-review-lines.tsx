'use client';
import type { InvoiceDocumentV2 } from '@procuremate/shared-types';
import {
  resolveReviewLines,
  type ReviewChoice,
  type ReviewContext,
} from '@/lib/invoices/purchase-review';

export function PurchaseReviewLines({
  document,
  choices,
  context,
  onDocument,
  onChoices,
  disabled,
}: {
  document: InvoiceDocumentV2;
  choices: ReviewChoice[];
  context: ReviewContext;
  onDocument: (document: InvoiceDocumentV2) => void;
  onChoices: (choices: ReviewChoice[]) => void;
  disabled: boolean;
}) {
  const rows = resolveReviewLines(document, choices, context.mappings, context.products);
  const matched = rows.filter((row) => row.matched);
  const unresolved = rows.filter((row) => !row.matched);
  const changeLine = (id: string, update: Partial<InvoiceDocumentV2['lines'][number]>) => {
    onDocument({
      ...document,
      lines: document.lines.map((line) => (line.id === id ? { ...line, ...update } : line)),
    });
    // An edited source line must be checked again; a prior explicit choice cannot silently survive it.
    onChoices(choices.filter((entry) => entry.lineId !== id));
  };
  const render = (row: (typeof rows)[number]) => {
    const line = row.line;
    const choice = row.choice;
    const changeChoice = (update: Partial<ReviewChoice>) =>
      onChoices([
        ...choices.filter((entry) => entry.lineId !== line.id),
        {
          lineId: line.id,
          inventoryItemId: row.product?.id ?? null,
          numerator: row.ratio?.numerator ?? '1',
          denominator: row.ratio?.denominator ?? '1',
          ...update,
        },
      ]);
    return (
      <fieldset key={line.id} className="purchase-review-line" disabled={disabled}>
        <legend>{line.description}</legend>
        <p>
          {row.matched
            ? `Matched: ${row.product?.name} · ${row.product?.room}`
            : choice?.inventoryItemId === null
              ? 'Kept unallocated — no product or stock assumed.'
              : (row.issue ?? 'Product selected — check the units against the source.')}
        </p>
        <div className="purchase-review-fields">
          <label>
            Description
            <input
              className="pm-input"
              value={line.description}
              onChange={(e) => changeLine(line.id, { description: e.target.value })}
            />
          </label>
          <label>
            Supplier SKU
            <input
              className="pm-input"
              value={line.product.sku ?? ''}
              placeholder="Unknown"
              onChange={(e) =>
                changeLine(line.id, { product: { ...line.product, sku: e.target.value || null } })
              }
            />
          </label>
          <label>
            Exact variant / size
            <input
              className="pm-input"
              value={line.product.variant ?? ''}
              placeholder="Unknown"
              onChange={(e) =>
                changeLine(line.id, {
                  product: { ...line.product, variant: e.target.value || null },
                })
              }
            />
          </label>
          <label>
            Purchase quantity
            <input
              className="pm-input"
              inputMode="decimal"
              value={line.quantity ?? ''}
              placeholder="Unknown"
              onChange={(e) => changeLine(line.id, { quantity: e.target.value || null })}
            />
          </label>
          <label>
            Purchase unit
            <input
              className="pm-input"
              value={line.unit ?? ''}
              placeholder="Unknown"
              onChange={(e) => changeLine(line.id, { unit: e.target.value || null })}
            />
          </label>
          <label>
            Unit price
            <input
              className="pm-input"
              inputMode="decimal"
              value={line.unit_price ?? ''}
              placeholder="Unknown"
              onChange={(e) => changeLine(line.id, { unit_price: e.target.value || null })}
            />
          </label>
          <label>
            Line amount ({document.currency ?? 'currency unknown'})
            <input
              className="pm-input"
              inputMode="decimal"
              value={line.amount ?? ''}
              placeholder="Unknown"
              onChange={(e) => changeLine(line.id, { amount: e.target.value || null })}
            />
          </label>
          <label>
            Exact inventory product
            <select
              className="pm-input"
              value={choice?.inventoryItemId === null ? 'unallocated' : (row.product?.id ?? '')}
              onChange={(e) => {
                if (!e.target.value) {
                  onChoices(choices.filter((entry) => entry.lineId !== line.id));
                  return;
                }
                const product = context.products.find((entry) => entry.id === e.target.value);
                const sameUnit = product?.unit === line.unit;
                changeChoice({
                  inventoryItemId: e.target.value === 'unallocated' ? null : e.target.value,
                  numerator: sameUnit ? '1' : '',
                  denominator: sameUnit ? '1' : '',
                });
              }}
            >
              <option value="">Choose a product</option>
              <option value="unallocated">Keep unallocated</option>
              {context.products.map((product) => (
                <option key={product.id} value={product.id}>
                  {product.name} · {product.unit} · {product.room}
                </option>
              ))}
            </select>
          </label>
        </div>
        {row.product && (
          <div className="purchase-review-fields">
            <label>
              Counting units per purchase unit
              <input
                className="pm-input"
                inputMode="numeric"
                value={row.ratio?.numerator ?? '1'}
                onChange={(e) => changeChoice({ numerator: e.target.value })}
              />
            </label>
            <label>
              Divided by
              <input
                className="pm-input"
                inputMode="numeric"
                value={row.ratio?.denominator ?? '1'}
                onChange={(e) => changeChoice({ denominator: e.target.value })}
              />
            </label>
            <p>
              {line.quantity ?? 'Unknown'} {line.unit ?? 'unknown purchase units'} →{' '}
              {row.quantity ?? 'Unknown'} {row.product.unit}. No stock is added.
            </p>
          </div>
        )}
        {line.adjustments.map((adjustment, index) => (
          <label key={index}>
            {adjustment.kind} (signed amount)
            <input
              className="pm-input"
              value={adjustment.amount ?? ''}
              placeholder="Unknown"
              onChange={(e) =>
                changeLine(line.id, {
                  adjustments: line.adjustments.map((entry, i) =>
                    i === index ? { ...entry, amount: e.target.value || null } : entry,
                  ),
                })
              }
            />
          </label>
        ))}
      </fieldset>
    );
  };
  return (
    <section aria-label="Purchase lines">
      <h3>
        {matched.length} lines matched · {rows.filter((row) => row.issue).length} need your decision
      </h3>
      {unresolved.map(render)}
      {matched.length > 0 && (
        <details>
          <summary>{matched.length} matched lines — review or correct</summary>
          {matched.map(render)}
        </details>
      )}
    </section>
  );
}
