import { useEffect, useState } from 'react';
import { Image, View } from 'react-native';
import { loadProductImage } from '../../lib/api/product-image';
import { useAppTheme } from '../../theme/use-app-theme';
import { Icon } from './icon';

export function ProductImage({
  name,
  sourceUrl,
  size = 80,
}: Readonly<{ name: string; sourceUrl: string | null; size?: number }>) {
  return <ImageContent key={sourceUrl ?? name} name={name} sourceUrl={sourceUrl} size={size} />;
}
function ImageContent({
  name,
  sourceUrl,
  size,
}: Readonly<{ name: string; sourceUrl: string | null; size: number }>) {
  const theme = useAppTheme();
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => {
    if (!sourceUrl) return;
    const controller = new AbortController();
    void loadProductImage(sourceUrl, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setUri(data);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [sourceUrl]);
  return (
    <View
      style={{
        width: size,
        height: size,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: theme.radii.md,
        backgroundColor: theme.colors.surfaceMuted,
      }}
    >
      {uri ? (
        <Image
          source={{ uri }}
          accessibilityLabel={`${name} product photo`}
          resizeMode="contain"
          style={{ width: size, height: size }}
          onError={() => setUri(null)}
        />
      ) : (
        <Icon name="track" color={theme.colors.textMuted} size={Math.min(size / 2, 48)} />
      )}
    </View>
  );
}
