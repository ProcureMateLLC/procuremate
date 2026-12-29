import { BentoLedger } from './bento-ledger';
import { BentoArgus } from './bento-argus';
import { BentoInvoice } from './bento-invoice';
import { BentoCamera } from './bento-camera';
import { I } from '@/components/design/icons';

export function Bento() {
  return (
    <section className="bento" id="features">
      <div className="sec-head">
        <h2 className="sec-h">
          What does <span className="serif">ProcureMate</span> do?
        </h2>
      </div>
      <div className="bento-grid">
        <BentoCamera />
        <BentoLedger />
        <CardAlerts />
        <BentoArgus />
        <BentoInvoice />
        <CardRelax />
      </div>
    </section>
  );
}

function CardAlerts() {
  return (
    <div className="b-card span-3 reveal">
      <div className="b-eye mono">— 03 / Warns</div>
      <h3>Alerts before the shelf goes empty.</h3>
      <p>Low stock, camera reviews, and move-or-buy decisions. Each alert shows the next action.</p>
      <div className="b-alerts">
        <div className="alert-pill">
          <span className="ic">{I.warning}</span>
          <div>
            <div className="name">Bandages running low</div>
            <div className="sub mono">Below target level · 10 units</div>
          </div>
          <span className="t">Now</span>
        </div>
        <div className="alert-pill">
          <span className="ic rose">●</span>
          <div>
            <div className="name">Camera change needs review</div>
            <div className="sub mono">3 proposed changes · supply room</div>
          </div>
          <span className="t">2h</span>
        </div>
        <div className="alert-pill">
          <span className="ic green">{I.check}</span>
          <div>
            <div className="name">Move before buying</div>
            <div className="sub mono">Paper towels · sibling room has surplus</div>
          </div>
          <span className="t">8h</span>
        </div>
      </div>
    </div>
  );
}

function CardRelax() {
  return (
    <div className="b-card span-2 reveal dark">
      <div className="b-eye mono">— 06 / Relax</div>
      <h3 style={{ fontSize: 22 }}>Spend less time counting.</h3>
      <p>
        Forward invoices, connect your camera, and review proposed changes and next actions in one
        place.
      </p>
      <div className="b-stat">
        <div className="num">90%</div>
        <div className="l">less time on inventory at one dental office</div>
      </div>
    </div>
  );
}
