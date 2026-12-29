'use client';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { updateRestockQuery } from '@/lib/buy/restock-query';

/**
 * Single search bar at the top of the Buy board: filters the (full) item list by
 * name via the `q` search param. Debounced so typing doesn't thrash the router.
 */
export function ItemSearchBar() {
  const search = useSearchParams();
  const [value, setValue] = useState(search.get('q') ?? '');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const cancelPendingSearch = () => {
      if (timer.current) clearTimeout(timer.current);
    };
    window.addEventListener('popstate', cancelPendingSearch);
    return () => {
      cancelPendingSearch();
      window.removeEventListener('popstate', cancelPendingSearch);
    };
  }, []);

  // Keep in sync if the URL changes from elsewhere (e.g. back button) —
  // adjusted during render (the documented pattern) instead of a setState-only
  // effect (react-hooks/set-state-in-effect). Compared by VALUE: the params
  // OBJECT from useSearchParams need not be referentially stable per render,
  // and an identity compare would re-adjust forever.
  const urlQuery = search.get('q') ?? '';
  const [prevUrlQuery, setPrevUrlQuery] = useState(urlQuery);
  if (prevUrlQuery !== urlQuery) {
    setPrevUrlQuery(urlQuery);
    setValue(urlQuery);
  }

  const push = (next: string) => {
    updateRestockQuery('q', next.trim() || null, 'replace');
  };

  const onChange = (next: string) => {
    setValue(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => push(next), 250);
  };

  return (
    <div className="buy-search">
      <span className="buy-search-icon" aria-hidden>
        <SearchGlyph />
      </span>
      <input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label="Search items"
        placeholder="Search items…"
        className="buy-search-input"
      />
    </div>
  );
}

function SearchGlyph() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}
