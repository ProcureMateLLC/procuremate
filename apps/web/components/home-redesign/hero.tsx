import Link from 'next/link';

export function Hero() {
  return (
    <section className="hero">
      <div className="hero-inner">
        <div className="hero-center">
          <h1>
            The supply room that <span className="serif">thinks</span> for itself.
          </h1>
          <p className="hero-sub">
            One camera watches one selected shelf area. Confirmed changes become reviewable
            inventory updates, and ProcureMate tells you what to move or buy next.
          </p>
          <div className="hero-cta">
            <Link href="/signup" className="btn btn-primary">
              Start free trial <span className="arr">→</span>
            </Link>
            <a href="#how" className="btn btn-ghost">
              See how it works
            </a>
          </div>
          <p className="hero-desktop-note">30 days free · No credit card required</p>
        </div>
      </div>
    </section>
  );
}
