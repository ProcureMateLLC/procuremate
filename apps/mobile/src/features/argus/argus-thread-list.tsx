import type { ChatThreadSummary } from '@procuremate/shared-types';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenModal } from '../../components/ui/screen-modal';
import { ScreenHeader } from '../../components/ui/screen-header';
import { Icon } from '../../components/ui/icon';
import { Input } from '../../components/ui/input';
import { chatPreviewText, groupChatThreads } from './thread-history';
import { Button } from '../../components/ui/button';
import { AppScreen } from '../../components/ui/app-screen';
import { StatePanel } from '../../components/ui/state-panel';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatRelativeTime } from './presentation';

export function ArgusThreadList({
  activeId,
  onClose,
  onNew,
  onOpen,
  threads,
  visible,
}: Readonly<{
  activeId: string | null;
  onClose: () => void;
  onNew: () => void;
  onOpen: (thread: ChatThreadSummary) => void;
  threads: readonly ChatThreadSummary[];
  visible: boolean;
}>) {
  const theme = useAppTheme();
  const [search, setSearch] = useState('');
  const groups = groupChatThreads(threads, search);
  return (
    <ScreenModal
      animationType={theme.reducedMotion ? 'none' : 'slide'}
      onRequestClose={onClose}
      visible={visible}
    >
      <AppScreen>
        <ScreenHeader title="Past chats" onBack={onClose} backLabel="Close" />
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.lg }}
        >
          <Input
            label="Search past chats"
            accessibilityLabel="Search past chats"
            value={search}
            onChangeText={setSearch}
            placeholder="Search titles and previews"
            autoCapitalize="none"
            autoCorrect={false}
          />
          <View style={styles.historyHeading}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              Conversations
            </Text>
            <Button label="New chat" onPress={onNew} variant="secondary" />
          </View>
          {threads.length === 0 ? (
            <StatePanel
              description="Your first conversation will appear here after you send a question."
              title="No saved conversations"
            />
          ) : groups.length === 0 ? (
            <StatePanel
              title="No matching chats"
              description="Try another name or word from the conversation."
            />
          ) : (
            groups.map((group) => (
              <View key={group.label} style={{ gap: theme.spacing.sm }}>
                <Text
                  accessibilityRole="header"
                  style={[theme.typography.bodyStrong, { color: theme.colors.textMuted }]}
                >
                  {group.label}
                </Text>
                {group.threads.map((thread) => {
                  const selected = activeId === thread.id;
                  return (
                    <Pressable
                      accessibilityLabel={`${thread.title}. ${selected ? 'Current conversation.' : 'Open conversation.'}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      key={thread.id}
                      onPress={() => onOpen(thread)}
                      style={({ pressed }) => [
                        styles.thread,
                        {
                          backgroundColor: selected ? theme.colors.aquaSoft : theme.colors.surface,
                          borderBottomColor: theme.colors.border,
                          borderRadius: theme.radii.sm,
                          opacity: pressed ? 0.82 : 1,
                          paddingVertical: theme.spacing.lg,
                          paddingHorizontal: theme.spacing.sm,
                        },
                      ]}
                    >
                      <View style={styles.threadCopy}>
                        <Text
                          numberOfLines={2}
                          style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
                        >
                          {thread.title}
                        </Text>
                        {thread.last_message_preview === null ? null : (
                          <Text
                            numberOfLines={2}
                            style={[theme.typography.caption, { color: theme.colors.textMuted }]}
                          >
                            {chatPreviewText(thread.last_message_preview)}
                          </Text>
                        )}
                        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                          {formatRelativeTime(thread.last_message_at ?? thread.created_at)}
                        </Text>
                      </View>
                      <Icon name="timeline" color={theme.colors.textMuted} size={20} />
                    </Pressable>
                  );
                })}
              </View>
            ))
          )}
        </ScrollView>
      </AppScreen>
    </ScreenModal>
  );
}

const styles = StyleSheet.create({
  historyHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  threadCopy: { flex: 1, minWidth: 0, gap: 4 },
  thread: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 76,
  },
});
