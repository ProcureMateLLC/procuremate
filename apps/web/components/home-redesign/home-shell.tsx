'use client';

import { useEffect, type CSSProperties } from 'react';
import { GeistSans } from 'geist/font/sans';
import { useReveal } from './use-reveal';
import './redesign.css';

export function HomeShell({ children }: { children: React.ReactNode }) {
  useReveal();
  useEffect(() => {
    const el = document.documentElement;
    const prev = el.style.scrollBehavior;
    el.style.scrollBehavior = 'smooth';
    return () => {
      el.style.scrollBehavior = prev;
    };
  }, []);
  return (
    <div
      className={`theme-redesign ${GeistSans.variable}`}
      style={
        {
          '--font-inter': 'Inter, system-ui, sans-serif',
          '--font-jetbrains-mono': 'JetBrains Mono, ui-monospace, monospace',
        } as CSSProperties
      }
    >
      {children}
    </div>
  );
}
