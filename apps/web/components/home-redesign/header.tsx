'use client';

import Link from 'next/link';
import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import { Tooltip } from '@/components/ui/tooltip';

const MOBILE_NAV_BREAKPOINT = 1080;

export function Header() {
  const navRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const onScroll = () => {
      nav.classList.toggle('scrolled', window.scrollY > 8);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onResize = () => {
      if (window.innerWidth > MOBILE_NAV_BREAKPOINT) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [open]);

  const close = () => setOpen(false);

  return (
    <>
      <header ref={navRef} className={open ? 'nav is-open' : 'nav'} id="nav">
        <div className="nav-inner">
          <Link href="/" onClick={close} aria-label="ProcureMate home">
            <Image
              className="nav-logo"
              src="/brand/wordmark-ai-navy.png"
              alt="ProcureMate"
              width={384}
              height={42}
              priority
            />
          </Link>
          <nav className="nav-links">
            <Link href="/#how">How it works</Link>
            <Link href="/#features">Features</Link>
            <Link href="/desktop">Desktop app</Link>
            <Link href="/#pricing">Pricing</Link>
          </nav>
          <div className="nav-spacer" />
          <div className="nav-right">
            <Link href="/login" className="signin">
              Sign in
            </Link>
            <Link href="/signup" className="btn btn-primary">
              Start free trial
            </Link>
          </div>
          <Tooltip label={open ? 'Close menu' : 'Open menu'}>
            <button
              type="button"
              className="nav-toggle"
              aria-label={open ? 'Close menu' : 'Open menu'}
              aria-expanded={open}
              aria-controls="nav-mobile-menu"
              onClick={() => setOpen((v) => !v)}
            >
              <span aria-hidden="true" />
              <span aria-hidden="true" />
              <span aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </header>
      <div id="nav-mobile-menu" className="nav-mobile" hidden={!open}>
        <Link href="/#how" onClick={close}>
          How it works
        </Link>
        <Link href="/#features" onClick={close}>
          Features
        </Link>
        <Link href="/desktop" onClick={close}>
          Desktop app
        </Link>
        <Link href="/#pricing" onClick={close}>
          Pricing
        </Link>
        <Link href="/#faq" onClick={close}>
          FAQ
        </Link>
        <div className="nav-mobile-foot">
          <Link href="/signup" onClick={close} className="btn btn-primary">
            Start free trial
          </Link>
          <Link href="/login" onClick={close} className="nav-mobile-signin">
            Sign in
          </Link>
        </div>
      </div>
    </>
  );
}
