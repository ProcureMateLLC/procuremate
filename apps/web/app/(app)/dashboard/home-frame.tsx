import type { ReactNode } from 'react';

/**
 * Home's centred 780px column (`.pm-home`) inside a frame as wide as the main column.
 * With `wideCameras` the frame becomes a width container, and the camera section alone
 * widens to min(1180px, the main column) once that column can hold the grid's three
 * tiles across (PM-643, design.css). Greeting, Argus and the cards stay at 780px.
 */
export function HomeFrame({
  wideCameras,
  children,
}: {
  wideCameras: boolean;
  children: ReactNode;
}) {
  return (
    <div className={wideCameras ? 'pm-home-frame has-wide-cameras' : 'pm-home-frame'}>
      <div className="pm-home">{children}</div>
    </div>
  );
}
