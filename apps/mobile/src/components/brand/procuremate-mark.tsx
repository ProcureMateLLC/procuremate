import { Image } from 'react-native';

const iconMarks = {
  aqua: require('../../../assets/brand/icon-aqua.png'),
  navy: require('../../../assets/brand/icon-navy.png'),
  white: require('../../../assets/brand/icon-white.png'),
} as const;

const wordmarkMarks = {
  navy: require('../../../assets/brand/logo.png'),
  white: require('../../../assets/brand/wordmark-white.png'),
} as const;

type ProcureMateMarkProps = Readonly<{
  accessibilityLabel?: string;
  kind?: 'icon' | 'wordmark';
  size?: number;
  variant?: keyof typeof iconMarks;
}>;

export function ProcureMateMark({
  accessibilityLabel,
  kind = 'icon',
  size = kind === 'wordmark' ? 42 : 40,
  variant = 'navy',
}: ProcureMateMarkProps) {
  const isWordmark = kind === 'wordmark';
  const source = isWordmark
    ? wordmarkMarks[variant === 'aqua' ? 'navy' : variant]
    : iconMarks[variant];

  return (
    <Image
      accessibilityLabel={accessibilityLabel ?? (isWordmark ? 'ProcureMate AI' : 'ProcureMate')}
      accessibilityRole="image"
      resizeMode="contain"
      source={source}
      style={{
        height: size,
        maxWidth: '100%',
        width: isWordmark
          ? Math.round(size * (variant === 'white' ? 512 / 106 : 2865 / 317))
          : size,
      }}
    />
  );
}
