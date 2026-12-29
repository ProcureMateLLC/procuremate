import { useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { useAppTheme } from '../../theme/use-app-theme';

export function NameChangeForm({
  currentName,
  save,
}: Readonly<{
  currentName: string;
  save: (name: string) => Promise<string>;
}>) {
  const theme = useAppTheme();
  const [name, setName] = useState(currentName);
  const [savedName, setSavedName] = useState(currentName);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const busy = useRef(false);
  const valid = name.trim().length > 0 && name.trim().length <= 120 && name.trim() !== savedName;
  return (
    <View style={{ gap: 12 }}>
      <Input
        label="Display name"
        value={name}
        maxLength={120}
        editable={!pending}
        autoComplete="name"
        onChangeText={(value) => {
          setName(value);
          setMessage(null);
        }}
      />
      {message ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[theme.typography.body, { color: theme.colors.text }]}
        >
          {message}
        </Text>
      ) : null}
      <Button
        label={pending ? 'Saving name…' : 'Save name'}
        disabled={pending || !valid}
        onPress={async () => {
          if (busy.current || !valid) return;
          busy.current = true;
          setPending(true);
          try {
            const saved = await save(name.trim());
            setSavedName(saved);
            setName(saved);
            setMessage('Name saved.');
          } catch {
            setMessage('Could not save your name. Check your connection and try again.');
          } finally {
            busy.current = false;
            setPending(false);
          }
        }}
      />
    </View>
  );
}
