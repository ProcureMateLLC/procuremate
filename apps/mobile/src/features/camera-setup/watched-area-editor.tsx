import { useEffect, useMemo, useState } from 'react';
import {
  Image,
  PanResponder,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type PanResponderGestureState,
} from 'react-native';

import type { WatchedArea } from '../../lib/api/phone-camera-setup';
import { useAppTheme } from '../../theme/use-app-theme';
import { watchedAreaFromPoints } from './watched-area';

export function WatchedAreaEditor({
  frame,
  area,
  onChange,
  onDrawing,
}: Readonly<{
  frame: string;
  area: WatchedArea | null;
  onChange: (box: WatchedArea | null) => void;
  onDrawing: (drawing: boolean) => void;
}>) {
  const theme = useAppTheme();
  const [width, setWidth] = useState(0);
  const [ratio, setRatio] = useState<number | null>(null);
  // A lost picture can unmount the editor midway through a drag.
  useEffect(() => () => onDrawing(false), [onDrawing]);
  const height = ratio ? width / ratio : 0;
  const responder = useMemo(() => {
    const draw = (event: GestureResponderEvent, gesture: PanResponderGestureState) => {
      const { locationX, locationY } = event.nativeEvent;
      onChange(
        watchedAreaFromPoints(
          { x: (locationX - gesture.dx) / width, y: (locationY - gesture.dy) / height },
          { x: locationX / width, y: locationY / height },
        ),
      );
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => width > 0 && height > 0,
      onMoveShouldSetPanResponder: () => width > 0 && height > 0,
      onPanResponderGrant: () => {
        onDrawing(true);
        onChange(null);
      },
      onPanResponderMove: draw,
      onPanResponderRelease: (event, gesture) => {
        draw(event, gesture);
        onDrawing(false);
      },
      onPanResponderTerminate: () => {
        onChange(null);
        onDrawing(false);
      },
      onPanResponderTerminationRequest: () => false,
    });
  }, [width, height, onChange, onDrawing]);
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Text style={[theme.typography.body, { color: theme.colors.text }]}>
        Drag a box around only the shelf or cabinet stock to watch.
      </Text>
      <View
        {...responder.panHandlers}
        testID="watched-area-editor"
        accessibilityLabel="Live camera picture. Drag to choose the shelf area."
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        style={{
          width: '100%',
          aspectRatio: ratio ?? 16 / 9,
          backgroundColor: theme.colors.surfaceMuted,
        }}
      >
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <Image
            source={{ uri: frame }}
            resizeMode="contain"
            style={StyleSheet.absoluteFill}
            onLoad={(event) => {
              const source = event.nativeEvent.source;
              if (source.width > 0 && source.height > 0) {
                const next = source.width / source.height;
                if (ratio !== null && Math.abs(next - ratio) > 0.001) onChange(null);
                setRatio(next);
              }
            }}
          />
        </View>
        {area && ratio ? (
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: `${area.x * 100}%`,
              top: `${area.y * 100}%`,
              width: `${area.width * 100}%`,
              height: `${area.height * 100}%`,
              borderWidth: 3,
              borderColor: theme.colors.aqua,
            }}
          />
        ) : null}
      </View>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        {area
          ? 'Watched area selected. Redraw the box to change it.'
          : 'Choose an area smaller than the whole picture.'}
      </Text>
    </View>
  );
}
