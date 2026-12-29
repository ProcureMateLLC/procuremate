import { cn } from '@/lib/utils/cn';

/**
 * Decorative texture accent built from the brand "p"-pattern PNGs in
 * `/public/brand/texture-0{1,2}-sm.png`.
 *
 * Both source PNGs are black on transparent, so we use them as a CSS mask
 * and tint with any brand color. Texture 01 is a tight orthogonal grid;
 * texture 02 is a diamond-rotated cluster best used as a corner / hero
 * accent.
 *
 *   <TexturePanel texture="01" tone="navy" />
 *   <TexturePanel texture="02" tone="aqua" tile className="opacity-30" />
 */

type Texture = '01' | '02';
type Tone = 'navy' | 'aqua' | 'green' | 'white' | 'black';

const TONE_TO_BG: Record<Tone, string> = {
  navy: 'bg-navy',
  aqua: 'bg-aqua',
  green: 'bg-green',
  white: 'bg-white',
  black: 'bg-black',
};

export function TexturePanel({
  texture = '02',
  tone = 'navy',
  tile = false,
  className,
}: {
  texture?: Texture;
  tone?: Tone;
  /** When true, repeat the source so it covers the whole panel. */
  tile?: boolean;
  className?: string;
}) {
  const url = `/brand/texture-${texture}-sm.png`;
  return (
    <div
      aria-hidden="true"
      className={cn('pointer-events-none', TONE_TO_BG[tone], className)}
      style={{
        WebkitMaskImage: `url(${url})`,
        maskImage: `url(${url})`,
        WebkitMaskRepeat: tile ? 'repeat' : 'no-repeat',
        maskRepeat: tile ? 'repeat' : 'no-repeat',
        WebkitMaskPosition: 'center',
        maskPosition: 'center',
        WebkitMaskSize: tile ? 'auto' : 'contain',
        maskSize: tile ? 'auto' : 'contain',
      }}
    />
  );
}
