import Link from 'next/link';

export function FinalCta() {
  return (
    <section className="cta-final" id="cta">
      <div className="cta-final-inner">
        <h2>
          Turn shelf changes into
          <br /> <span className="serif">clear next actions.</span>
        </h2>
        <div className="cta-final-actions">
          <Link href="/signup" className="btn btn-primary">
            Start free trial <span className="arr">→</span>
          </Link>
          <a href="#pricing" className="btn btn-ghost">
            See pricing
          </a>
        </div>
      </div>
    </section>
  );
}
