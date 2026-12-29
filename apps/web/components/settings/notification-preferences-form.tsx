'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

interface Prefs {
  notify_low_stock: boolean;
  notify_camera_offline: boolean;
  notify_review_queue: boolean;
  notify_daily_summary: boolean;
}

const ROWS: { key: keyof Prefs; label: string; description: string }[] = [
  {
    key: 'notify_low_stock',
    label: 'Low stock alerts',
    description:
      'Bell and Desktop for everyone, and email to owners and managers, when an item falls below its target and other rooms don’t have enough spare to cover it.',
  },
  {
    key: 'notify_camera_offline',
    label: 'Camera offline alerts',
    description: 'Email when a camera stops reporting for more than an hour.',
  },
  {
    key: 'notify_review_queue',
    label: 'Review-queue notifications',
    // Deliberately says "in the app", not "Email". This preference only drives
    // the in-app bell — there is no review-queue email — and the old wording
    // promised one, so anyone who turned it on for email got silence.
    description: 'Show a notification in the app when camera events need a human decision.',
  },
  {
    key: 'notify_daily_summary',
    label: 'Daily summary',
    description: 'Once-a-day digest of activity, low stock, and pending reviews.',
  },
];

export function NotificationPreferencesForm({ initial }: { initial: Prefs }) {
  const router = useRouter();
  const [prefs, setPrefs] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    const res = await fetch('/api/org', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(prefs),
    });
    setBusy(false);
    if (res.ok) {
      setSavedAt(new Date().toLocaleTimeString());
      router.refresh();
    }
  }

  return (
    <Card>
      <CardContent className="space-y-4 p-6">
        {ROWS.map((row) => (
          <label
            key={row.key}
            className="flex cursor-pointer items-start justify-between gap-4 rounded-md border p-4 hover:bg-accent"
          >
            <div>
              <p className="font-medium">{row.label}</p>
              <p className="text-body-sm text-ink-2">{row.description}</p>
            </div>
            <input
              type="checkbox"
              className="mt-1 h-5 w-5 cursor-pointer"
              checked={prefs[row.key]}
              onChange={(e) => setPrefs((p) => ({ ...p, [row.key]: e.target.checked }))}
            />
          </label>
        ))}

        <div className="flex items-center gap-2 pt-2">
          <Button onClick={() => void save()} disabled={busy}>
            {busy ? 'Saving…' : 'Save preferences'}
          </Button>
          {savedAt && (
            <span className="text-tiny font-medium uppercase tracking-wider text-ink-3">
              Saved at {savedAt}
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
