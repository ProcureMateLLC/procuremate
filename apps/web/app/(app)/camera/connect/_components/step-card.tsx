import type { ReactNode } from 'react';

/**
 * Card shell for the connect page's single handoff card — matches the app's
 * surface card (white panel, hairline border, rounded). The name is historical:
 * the multi-step wizard it once framed now lives in the Helper's local page.
 */
export function StepCard({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="cam-flow-card">
      <h2 className="cam-flow-card-title">{title}</h2>
      {description && <p className="cam-flow-card-copy">{description}</p>}
      <div className="cam-flow-card-body">{children}</div>
    </section>
  );
}
