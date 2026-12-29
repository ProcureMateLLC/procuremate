import Image from 'next/image';
import { cn } from '@/lib/utils/cn';

/**
 * ProcureMate brand mark. Renders the official wordmark or "p" icon from
 * `/public/brand`, optimized via `next/image`. Supports all five brand tones
 * (navy / white / aqua / green / black), stacked layout, and the "AI"
 * variant of the wordmark.
 */

type Tone = 'navy' | 'white' | 'aqua' | 'green' | 'black';
type Layout = 'wordmark' | 'stacked' | 'icon';

interface LogoProps {
  /** Color of the mark itself. */
  tone?: Tone;
  /** Horizontal wordmark, stacked wordmark, or just the "p" icon. */
  layout?: Layout;
  /** Append the small "AI" superscript in aqua to the wordmark. */
  withAi?: boolean;
  /** Show only the "p" icon. Equivalent to `layout="icon"`. */
  iconOnly?: boolean;
  /** Set when the logo is above the fold (eg in headers). */
  priority?: boolean;
  className?: string;
  /** Approximate displayed height in px — drives intrinsic image sizing. */
  height?: number;
}

// Intrinsic pixel dimensions of the actual source PNGs in /public/brand, passed
// to next/image verbatim so the declared aspect ratio matches each asset exactly.
// Display size is driven by CSS (height + width:auto) below. Previously the width
// was computed as round(height * ratio), which drifted ~1px from the optimizer's
// rounded output — tripping next/image's "width or height modified" warning and
// slightly squishing the mark. Stacked is identical with or without the AI suffix.
const INTRINSIC = {
  wordmark: { w: 7547, h: 951 }, // ~7.94
  wordmarkAi: { w: 8593, h: 951 }, // ~9.04
  stacked: { w: 4734, h: 1893 }, // ~2.50
  icon: { w: 4332, h: 5741 }, // ~0.755
} as const;

export function Logo({
  tone = 'navy',
  layout = 'wordmark',
  withAi = false,
  iconOnly = false,
  priority = false,
  className,
  height = 28,
}: LogoProps) {
  const resolvedLayout: Layout = iconOnly ? 'icon' : layout;
  const src = pathFor(resolvedLayout, tone, withAi);

  const intrinsic = intrinsicFor(resolvedLayout, withAi);
  // Approximate displayed width, for the `sizes` hint and layout reservation.
  const displayWidth = Math.round(height * (intrinsic.w / intrinsic.h));

  return (
    <Image
      src={src}
      alt={withAi ? 'ProcureMate AI' : 'ProcureMate'}
      width={intrinsic.w}
      height={intrinsic.h}
      priority={priority}
      sizes={`${displayWidth}px`}
      // Size by height; width follows the intrinsic ratio. Keeping the declared
      // width/height equal to the source dimensions means no aspect-ratio warning.
      style={{ height, width: 'auto' }}
      className={cn('select-none', className)}
    />
  );
}

function intrinsicFor(layout: Layout, withAi: boolean): { w: number; h: number } {
  if (layout === 'icon') return INTRINSIC.icon;
  if (layout === 'stacked') return INTRINSIC.stacked;
  return withAi ? INTRINSIC.wordmarkAi : INTRINSIC.wordmark;
}

function pathFor(layout: Layout, tone: Tone, withAi: boolean): string {
  if (layout === 'icon') {
    // Icon ships in navy / aqua / white / black; green falls back to navy.
    const t = tone === 'green' ? 'navy' : tone;
    return `/brand/icon-${t}.png`;
  }
  const prefix = layout === 'stacked' ? 'stacked' : 'wordmark';
  const ai = withAi ? 'ai-' : '';
  return `/brand/${prefix}-${ai}${tone}.png`;
}
