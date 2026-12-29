import Link from 'next/link';
import Image from 'next/image';

export function Footer() {
  return (
    <footer>
      <div className="foot-inner">
        <div className="foot-top">
          <div className="foot-brand">
            <Image src="/brand/wordmark-ai-navy.png" alt="ProcureMate" width={384} height={42} />
            <p>
              The supply room that thinks for itself. Reviewable shelf changes, fewer surprises,
              clear next actions.
            </p>
          </div>
          <div className="foot-col">
            <h4>Product</h4>
            <Link href="/#features">Features</Link>
            <Link href="/#how">How it works</Link>
            <Link href="/desktop">Desktop app</Link>
            <Link href="/#pricing">Pricing</Link>
            <Link href="/#faq">FAQ</Link>
          </div>
          <div className="foot-col">
            <h4>Company</h4>
            <Link href="/security">Security</Link>
            <a href="mailto:hello@procuremateai.com">Contact</a>
          </div>
          <div className="foot-col">
            <h4>Legal</h4>
            <Link href="/privacy">Privacy</Link>
            <Link href="/terms">Terms</Link>
            <Link href="/login">Web sign in</Link>
          </div>
        </div>
        <div className="foot-bottom">
          <div>© 2026 ProcureMate, Inc.</div>
          <div style={{ display: 'flex', gap: 18 }}>
            <a
              href="mailto:hello@procuremateai.com"
              style={{ color: 'inherit', textDecoration: 'none' }}
            >
              hello@procuremateai.com
            </a>
          </div>
        </div>
      </div>
    </footer>
  );
}
