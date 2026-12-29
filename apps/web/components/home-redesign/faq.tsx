import { CAMERA_CLIP_ANALYSIS_DETAIL } from '@/lib/camera/camera-privacy-copy';

export function Faq() {
  return (
    <section className="faq-section" id="faq">
      <div className="sec-head">
        <span className="sec-eye mono">Questions</span>
        <h2 className="sec-h">
          Things people <span className="serif">always</span> ask.
        </h2>
      </div>
      <div className="faq-wrap">
        <details className="faq" open>
          <summary>Does this replace my POS or just add to it?</summary>
          <p>
            It complements it. POS tells you what sold. ProcureMate shows confirmed shelf changes,
            including activity without a transaction, and keeps each proposed count change
            reviewable.
          </p>
        </details>
        <details className="faq">
          <summary>What happens to people on camera?</summary>
          <p>
            There is no facial recognition. ProcureMate Desktop watches the selected network-camera
            shelf area on the facility computer. {CAMERA_CLIP_ANALYSIS_DETAIL} Continuous video
            never leaves the facility computer. Clips and the shelf-change result travel over
            authenticated HTTPS. Results remain proposed inventory changes behind the confidence and
            review gates; auto-apply is off by default. Manual shelf-photo scans are separate: only
            still images a user chooses to submit can be sent to cloud vision providers.
          </p>
        </details>
        <details className="faq">
          <summary>How accurate is it, really?</summary>
          <p>
            Accuracy varies by room, camera angle, lighting, and product. Camera results stay as
            proposed inventory changes until the review gate accepts them. High-confidence changes
            can auto-apply only when the organization deliberately enables that setting; it is off
            by default.
          </p>
        </details>
        <details className="faq">
          <summary>What cameras do you work with?</summary>
          <p>
            ProcureMate Desktop monitors network cameras available through ONVIF or RTSP. Send us
            the make and model before buying one and we will confirm the fit.
          </p>
        </details>
        <details className="faq">
          <summary>Can you handle a busy room with lots of motion?</summary>
          <p>
            The on-site runtime waits for a stable shelf, a change, and a stable after-state before
            it creates a result. It does not guess while people or products are still moving;
            ambiguous changes stay reviewable or are discarded by the safety gates.
          </p>
        </details>
        <details className="faq">
          <summary>What happens if my internet goes down?</summary>
          <p>
            Network-camera monitoring keeps running on the facility computer. Pending results use a
            durable on-site queue and retry when the connection returns; no authoritative count
            change bypasses the review gate. Cloud identification of camera clips and manual
            shelf-photo analysis need a connection because they use cloud vision providers.
          </p>
        </details>
        <details className="faq">
          <summary>Is my data private and secure?</summary>
          <p>
            Your inventory data is yours. We do not sell it, share it, or use it to train models
            without your consent.
          </p>
        </details>
        <details className="faq">
          <summary>Do you support multiple locations?</summary>
          <p>Yes. Multi-location dashboards with cross-site rollups are included on all plans.</p>
        </details>
      </div>
    </section>
  );
}
