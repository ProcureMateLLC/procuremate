import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { Icon } from '../../components/ui/icon';
import { useAppTheme } from '../../theme/use-app-theme';

export function ArgusComposer({
  busy,
  draft,
  onChange,
  onSend,
  onStop,
  streaming,
  attachmentName,
  attachmentPending,
  onAttach,
  onRemoveAttachment,
}: Readonly<{
  busy: boolean;
  draft: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  streaming: boolean;
  attachmentName: string | null;
  attachmentPending: boolean;
  onAttach: () => void;
  onRemoveAttachment: () => void;
}>) {
  const theme = useAppTheme();
  const canSend = (draft.trim().length > 0 || attachmentName !== null) && !busy;

  return (
    <View
      style={[
        styles.shell,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          padding: theme.spacing.md,
          margin: theme.spacing.lg,
          borderRadius: theme.radii.lg,
        },
      ]}
    >
      <TextInput
        accessibilityLabel="Message Argus"
        editable={!busy}
        maxLength={20_000}
        multiline
        onChangeText={onChange}
        placeholder="Message Argus"
        placeholderTextColor={theme.colors.textMuted}
        style={[
          styles.input,
          theme.typography.body,
          {
            color: theme.colors.text,
            minHeight: theme.sizing.minimumTouchTarget,
          },
        ]}
        value={draft}
      />
      {attachmentName === null ? null : (
        <View style={styles.tools}>
          <Text
            numberOfLines={2}
            style={[styles.filename, theme.typography.caption, { color: theme.colors.text }]}
          >
            {attachmentName}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Remove attachment"
            disabled={busy}
            accessibilityState={{ disabled: busy }}
            onPress={onRemoveAttachment}
            style={styles.action}
          >
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              Remove
            </Text>
          </Pressable>
        </View>
      )}
      <View style={styles.tools}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Attach a file"
          disabled={busy}
          accessibilityState={{ disabled: busy, busy: attachmentPending }}
          onPress={onAttach}
          style={[styles.action, { opacity: busy ? 0.5 : 1 }]}
        >
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {attachmentPending ? 'Uploading…' : '+ Attach'}
          </Text>
        </Pressable>
        <Pressable
          accessibilityLabel={streaming ? 'Stop' : 'Send'}
          accessibilityRole="button"
          accessibilityState={{ disabled: streaming ? false : !canSend }}
          disabled={streaming ? false : !canSend}
          onPress={streaming ? onStop : onSend}
          style={({ pressed }) => [
            styles.action,
            {
              backgroundColor: streaming ? theme.colors.critical : theme.colors.aqua,
              borderRadius: theme.radii.pill,
              minHeight: theme.sizing.minimumTouchTarget,
              minWidth: theme.sizing.minimumTouchTarget,
              opacity: streaming ? (pressed ? 0.78 : 1) : canSend ? (pressed ? 0.78 : 1) : 0.45,
            },
          ]}
        >
          {streaming ? (
            <Text style={[theme.typography.caption, { color: theme.colors.onCritical }]}>Stop</Text>
          ) : (
            <Icon name="chevron" color={theme.colors.navy} size={20} />
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  action: { alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, minHeight: 44 },
  filename: { flex: 1 },
  tools: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  input: { maxHeight: 132, paddingHorizontal: 4, paddingVertical: 10 },
  shell: {
    borderWidth: 1,
    gap: 8,
  },
});
