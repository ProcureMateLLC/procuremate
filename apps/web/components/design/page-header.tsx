import type { ReactNode } from 'react';

export interface PageHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** A `<BackLink/>` or `<HistoryBackLink/>`, shown above the title. */
  back?: ReactNode;
  /** Right-aligned controls. Holds at most one `.pm-btn.is-primary`. */
  actions?: ReactNode;
  /** A thumbnail before the title (the item page's product picture). */
  media?: ReactNode;
  /** Controls that sit right beside the title, outside the `<h1>` (rename). */
  titleAccessory?: ReactNode;
  /** Home's greeting uses Large title; every other page uses Title. */
  size?: 'title' | 'large-title';
  className?: string;
}

/**
 * The one page header: every core page's title is the same size, weight and
 * colour, in an `<h1>`. It replaced `.pm-topbar` with `.pm-h1` / `.pm-title`,
 * which gave titles two sizes and two colours depending on the class a page
 * happened to use. No hooks, so it renders in Server Components.
 */
export function PageHeader({
  title,
  subtitle,
  back,
  actions,
  media,
  titleAccessory,
  size = 'title',
  className,
}: PageHeaderProps) {
  const classes = ['pm-page-head', size === 'large-title' ? 'is-large' : null, className]
    .filter(Boolean)
    .join(' ');
  const hasActions = actions !== undefined && actions !== null && actions !== false;
  const heading = <h1 className="pm-page-head-title">{title}</h1>;
  const text = (
    <div className="pm-page-head-text">
      {titleAccessory ? (
        <div className="pm-page-head-title-row">
          {heading}
          {titleAccessory}
        </div>
      ) : (
        heading
      )}
      {subtitle ? <div className="pm-page-head-sub">{subtitle}</div> : null}
    </div>
  );
  return (
    <header className={classes}>
      {back ? <div className="pm-page-head-back">{back}</div> : null}
      <div className="pm-page-head-main">
        {media ? (
          <div className="pm-page-head-lead">
            <div className="pm-page-head-media">{media}</div>
            {text}
          </div>
        ) : (
          text
        )}
        {hasActions ? <div className="pm-page-head-actions">{actions}</div> : null}
      </div>
    </header>
  );
}
