'use client';
import { useEffect, useState } from 'react';
export function PurchaseReviewDocument({ id, derived = false }: { id: string; derived?: boolean }) {
  const [source, setSource] = useState<{ url: string; pdf: boolean; text?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    let url: string | null = null;
    void (async () => {
      try {
        const response = await fetch(`/api/buy/purchase-review/source?id=${id}`, {
          signal: abort.signal,
          cache: 'no-store',
        });
        if (!response.ok) {
          const body = (await response.json()) as { error?: { message?: string } };
          throw new Error(body.error?.message ?? 'Source preview unavailable.');
        }
        const blob = await response.blob();
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setSource({
          url,
          pdf: blob.type === 'application/pdf',
          ...(blob.type.startsWith('text/plain') ? { text: await blob.text() } : {}),
        });
      } catch (problem) {
        if (!abort.signal.aborted)
          setError(problem instanceof Error ? problem.message : 'Source preview unavailable.');
      }
    })();
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, retry]);
  return (
    <section
      className="purchase-review-source"
      aria-label={
        derived || source?.text !== undefined ? 'Extracted email evidence' : 'Original source'
      }
    >
      <h3>
        {derived || source?.text !== undefined ? 'Extracted email evidence' : 'Original source'}
      </h3>
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="pm-btn"
            onClick={() => {
              setError(null);
              setSource(null);
              setRetry(retry + 1);
            }}
          >
            Retry source preview
          </button>
        </div>
      ) : source ? (
        <>
          {source.text !== undefined ? (
            <pre>{source.text}</pre>
          ) : source.pdf ? (
            <iframe src={source.url} title="Original invoice PDF" sandbox="" />
          ) : (
            <img src={source.url} alt="Original uploaded invoice or receipt" />
          )}
          <a href={source.url} target="_blank" rel="noreferrer" className="pm-btn">
            {derived || source.text !== undefined
              ? 'Open extracted evidence'
              : 'Open original source'}
          </a>
        </>
      ) : (
        <p role="status">Loading original source…</p>
      )}
    </section>
  );
}
