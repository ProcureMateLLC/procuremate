export function Timeline() {
  return (
    <section className="timeline-section" id="how">
      <div className="sec-head">
        <h2 className="sec-h">
          Up and running before
          <br />
          your <span className="serif">coffee</span> goes cold.
        </h2>
      </div>
      <div className="timeline">
        <div className="tl-row reveal">
          <div className="tl-num">01</div>
          <div>
            <h3 className="tl-h">
              Connect your <br />
              <span className="serif">camera.</span>
            </h3>
          </div>
          <div className="tl-body">
            <p>
              Connect an ONVIF/RTSP security camera you already have. ProcureMate Desktop keeps
              network-camera monitoring running.
            </p>
            <div className="tl-card">
              <div className="head">
                <span>Step 1 of 3</span>
                <span>~3 min</span>
              </div>
              <div className="tl-card-row">
                <span>Camera connected</span>
                <span className="arrow">→</span>
                <span className="ok">looks good</span>
              </div>
            </div>
          </div>
        </div>
        <div className="tl-row reveal">
          <div className="tl-num">02</div>
          <div>
            <h3 className="tl-h">
              Choose what it watches.
              <br /> <span className="serif">Once.</span>
            </h3>
          </div>
          <div className="tl-body">
            <p>
              Choose the room and draw one box around the shelf area each camera should watch. There
              are no items to label and no scanning routine to teach your staff.
            </p>
            <div className="tl-card">
              <div className="head">
                <span>Step 2 of 3</span>
                <span>~2 min</span>
              </div>
              <div className="tl-card-row">
                <span>Room assigned</span>
                <span className="arrow">→</span>
                <span className="ok">Supply room</span>
              </div>
              <div className="tl-card-row">
                <span>Shelf area</span>
                <span className="arrow">→</span>
                <span className="ok">selected</span>
              </div>
              <div className="tl-card-row">
                <span>Camera check</span>
                <span className="arrow">→</span>
                <span className="ok">ready</span>
              </div>
            </div>
          </div>
        </div>
        <div className="tl-row reveal">
          <div className="tl-num">03</div>
          <div>
            <h3 className="tl-h">
              No more Excel.
              <br />
              <span className="serif">Truly.</span>
            </h3>
          </div>
          <div className="tl-body">
            <p>
              Each confirmed network-camera shelf change becomes a proposed inventory update;
              continuous video stays on the facility computer, and only short clips of the change go
              to the cloud for identification. Once approved, counts, alerts, and the next
              move-or-buy action stay together.
            </p>
            <div className="tl-card">
              <div className="head">
                <span>After review</span>
                <span>count updated</span>
              </div>
              <div className="tl-card-row">
                <span>Toothbrushes</span>
                <span className="arrow">−2</span>
                <span className="ok">36 left</span>
              </div>
              <div className="tl-card-row">
                <span>Canned soup</span>
                <span className="arrow">+12</span>
                <span className="ok">96 left</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
