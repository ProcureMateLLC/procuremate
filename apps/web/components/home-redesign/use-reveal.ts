'use client';

import { useEffect } from 'react';

/**
 * Mounts an IntersectionObserver that toggles `.in` on every `.reveal` element
 * within the document once it scrolls into view. Idempotent across re-mounts.
 */
export function useReveal() {
  useEffect(() => {
    const els = Array.from(document.querySelectorAll('.theme-redesign .reveal'));
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add('in');
            io.unobserve(e.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: '0px 0px -40px 0px' },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []);
}
