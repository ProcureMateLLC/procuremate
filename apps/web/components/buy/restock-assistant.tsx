'use client';

import { useState } from 'react';
import { I } from '@/components/design/icons';
import { dispatchMateAsk } from '@/lib/chat/ask-event';
import type { CartLine } from '@/lib/buy/checkout-model';
import { packNoun } from '@/lib/buy/pack';

/** Opens the existing Argus conversation with the order the user is looking at. */
export function RestockAssistant({ lines }: { lines: CartLine[] }) {
  const [question, setQuestion] = useState('');
  const ask = (prompt: string) => {
    const order = lines
      .slice(0, 30)
      .map((line) => {
        // Posted as the person's own chat message, so it has to read right:
        // "1 pack of 35 (35 units)", and a singly-sold item is just "3 units".
        const count = `${line.qty} ${packNoun(line.qty, line.packSize)}`;
        const amount =
          line.packSize > 1
            ? `${count} of ${line.packSize} (${line.qty * line.packSize} units)`
            : count;
        return `${line.name}: ${amount}, ${line.vendorName}, $${(line.qty * line.packPrice).toFixed(2)}.`;
      })
      .join('\n');
    dispatchMateAsk(
      order ? `${prompt}\n\nMy current Restock order (not yet purchased):\n${order}` : prompt,
    );
    setQuestion('');
  };
  return (
    <section className="restock-assistant" aria-label="Ask Argus about restocking">
      <div className="restock-assistant-intro">
        <span className="restock-assistant-icon" aria-hidden>
          {I.sparkle}
        </span>
        <div>
          <strong>Restock with Argus</strong>
          <p>Find what you need. Know how much to buy.</p>
        </div>
      </div>
      <form
        className="restock-assistant-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (question.trim()) ask(question.trim());
        }}
      >
        <input
          aria-label="Ask Argus"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="Ask about quantities, stores, or savings…"
          maxLength={1000}
        />
        <button type="submit" className="pm-btn is-aqua" disabled={!question.trim()}>
          Ask Argus
        </button>
      </form>
      <button
        type="button"
        className="restock-assistant-suggestion"
        onClick={() =>
          ask(
            lines.length
              ? 'Review my order. Am I buying the right quantities? Can we move stock instead or save money?'
              : 'What should I restock? Check what we can move between rooms before recommending purchases.',
          )
        }
      >
        {lines.length ? 'Check my order' : 'What do I need?'}
      </button>
    </section>
  );
}
