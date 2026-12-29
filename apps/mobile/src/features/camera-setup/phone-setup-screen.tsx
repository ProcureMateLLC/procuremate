import { CAMERA_PRIVACY_DETAIL } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Crypto from 'expo-crypto';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AppState, Pressable, ScrollView, Text } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { ScreenHeader } from '../../components/ui/screen-header';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { phoneSetupLocal, supportsPhoneSetup } from '../../lib/api/phone-camera-local';
import {
  loadPhoneSetupOptions,
  phoneSetupCloud,
  type WatchedArea,
} from '../../lib/api/phone-camera-setup';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { SetupController, type SetupCamera } from './setup-controller';
import { createSetupStore } from './setup-store';
import { WatchedAreaEditor } from './watched-area-editor';

function waitForComputer(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('cancelled'));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(new Error('cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 2000);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export function PhoneSetupScreen({
  bootstrap,
  onBack,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
}>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const supported = supportsPhoneSetup() && bootstrap.role !== 'staff';
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const options = useQuery({
    queryKey: mobileProductQueryKey(scope, 'camera-setup'),
    queryFn: ({ signal }) => loadPhoneSetupOptions({ signal }),
    enabled: supported,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const controller = useMemo(
    () =>
      new SetupController({
        cloud: phoneSetupCloud,
        local: phoneSetupLocal,
        store: createSetupStore({
          userId: bootstrap.user.id,
          organizationId: bootstrap.organization.id,
        }),
        request: (agentId) => ({
          request_id: Crypto.randomUUID(),
          agent_id: agentId,
          nonce: Array.from(Crypto.getRandomBytes(32), (value) =>
            value.toString(16).padStart(2, '0'),
          ).join(''),
        }),
        wait: waitForComputer,
      }),
    [bootstrap.user.id, bootstrap.organization.id],
  );
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const [camera, setCamera] = useState<SetupCamera | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [host, setHost] = useState('');
  const [roomId, setRoomId] = useState('');
  const [box, setBox] = useState<WatchedArea | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [drawing, setDrawing] = useState(false);

  useEffect(() => {
    const listener = AppState.addEventListener('change', (next) => {
      if (next === 'background') {
        controller.pause();
        setPassword('');
        setDrawing(false);
      }
    });
    return () => {
      listener.remove();
      void controller.cancel();
    };
  }, [controller]);
  useEffect(() => {
    if (state.stage !== 'preview') return;
    const timer = setInterval(() => {
      void controller.refreshPreview();
    }, 1500);
    return () => clearInterval(timer);
  }, [controller, state.stage]);
  useEffect(() => {
    if (!state.frame) return;
    const timer = setTimeout(() => controller.expirePreview(state.frameRevision), 3000);
    return () => clearTimeout(timer);
  }, [controller, state.frame, state.frameRevision]);
  useEffect(() => {
    if (state.stage !== 'saved') return;
    const invalidationScope = {
      userId: bootstrap.user.id,
      organizationId: bootstrap.organization.id,
    };
    void Promise.all(
      mobileInvalidationPlan(invalidationScope, 'camera-setup').map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  }, [state.stage, queryClient, bootstrap.user.id, bootstrap.organization.id]);

  const leave = () => {
    setPassword('');
    void controller.cancel();
    onBack();
  };
  const login = async () => {
    if (!camera) return;
    const secret = password;
    setPassword('');
    setBox(null);
    setAcknowledged(false);
    await controller.checkLogin(camera, username, secret);
  };
  const bodyStyle = [theme.typography.body, { color: theme.colors.textMuted }];
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader title="Add camera" onBack={leave} />
      <ScrollView
        scrollEnabled={!drawing}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.lg }}
      >
        {!supported ? (
          <StatePanel
            title="Connect on the facility computer"
            description="Open ProcureMate on the computer beside your cameras, then choose Cameras → Add camera. Phone setup requires iOS 18 or later and a manager account."
            actionLabel="Back to cameras"
            onAction={leave}
            tone="empty"
          />
        ) : options.isError ? (
          <StatePanel
            title="Use the facility computer for setup"
            description={
              isApiProblem(options.error)
                ? options.error.message
                : 'Setup could not load. Check your internet connection and try again.'
            }
            actionLabel="Try again"
            onAction={() => void options.refetch()}
            tone="empty"
          />
        ) : options.isPending ? (
          <StatePanel
            title="Finding your facility computers"
            description="Keep this phone on the facility Wi-Fi."
            tone="empty"
          />
        ) : (
          <>
            {state.error ? (
              <StatePanel title="Setup needs attention" description={state.error} tone="error" />
            ) : null}
            {state.stage === 'saved' ? (
              <StatePanel
                title="Camera saved"
                description="Keep ProcureMate running on the facility computer. Return to Cameras to check that it is watching. Setup does not change inventory counts."
                actionLabel="Check camera status"
                onAction={leave}
                tone="success"
              />
            ) : state.stage === 'preview' ? (
              <>
                {state.frame ? (
                  <WatchedAreaEditor
                    frame={state.frame}
                    area={box}
                    onChange={setBox}
                    onDrawing={setDrawing}
                  />
                ) : (
                  <StatePanel
                    title="Waiting for a fresh picture"
                    description="Check that the camera and facility computer are connected."
                    tone="empty"
                  />
                )}
                <Card>
                  <Text style={[theme.typography.title, { color: theme.colors.text }]}>
                    Which room?
                  </Text>
                  {options.data.rooms.length === 0 ? (
                    <Text style={bodyStyle}>
                      Create a room in Locations, then return to camera setup.
                    </Text>
                  ) : (
                    options.data.rooms.map((room) => (
                      <Button
                        key={room.id}
                        label={room.name}
                        variant={room.id === roomId ? 'primary' : 'secondary'}
                        onPress={() => setRoomId(room.id)}
                      />
                    ))
                  )}
                </Card>
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: acknowledged }}
                  onPress={() => setAcknowledged((value) => !value)}
                  style={{ padding: theme.spacing.md }}
                >
                  <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                    {acknowledged ? '✓ ' : '○ '}I want this camera to watch the selected area while
                    ProcureMate runs on the facility computer. {CAMERA_PRIVACY_DETAIL}
                  </Text>
                </Pressable>
                <Button
                  label="Save watched area"
                  loadingLabel="Saving camera"
                  disabled={!box || !roomId || !acknowledged || !state.frame || state.busy}
                  onPress={() => (box ? controller.save(roomId, box) : undefined)}
                />
                <Button
                  label="Start again"
                  variant="quiet"
                  onPress={() => controller.restart()}
                  disabled={state.busy}
                />
              </>
            ) : state.stage === 'camera' ? (
              <>
                <Text style={bodyStyle}>
                  Choose your camera. Its picture and camera login stay between this phone and the
                  facility computer during setup.
                </Text>
                {state.cameras.map((value) => (
                  <Button
                    key={value.id}
                    label={`${value.brand ?? 'Camera'} ${value.model ?? ''} · ${value.ip}`}
                    variant={camera?.id === value.id ? 'primary' : 'secondary'}
                    disabled={state.busy}
                    onPress={() => {
                      setCamera(value);
                      setPassword('');
                      setUsername('');
                    }}
                  />
                ))}
                {camera ? (
                  <Card>
                    <Text style={bodyStyle}>
                      For Tapo, create a Camera Account in the Tapo app’s Advanced Settings. Use
                      that account here.
                    </Text>
                    <Input
                      label="Camera username"
                      value={username}
                      onChangeText={setUsername}
                      autoCapitalize="none"
                      autoCorrect={false}
                      maxLength={256}
                    />
                    <Input
                      label="Camera password"
                      value={password}
                      onChangeText={setPassword}
                      secureTextEntry
                      autoCapitalize="none"
                      autoCorrect={false}
                      autoComplete="off"
                      textContentType="none"
                      maxLength={1024}
                    />
                    <Button
                      label="Check live view"
                      loadingLabel="Checking camera"
                      onPress={login}
                      disabled={state.busy}
                    />
                  </Card>
                ) : null}
                <Button
                  label="Check for cameras"
                  variant="secondary"
                  disabled={state.busy}
                  onPress={() => controller.refreshCameras()}
                />
                <Button
                  label="Search network"
                  variant="secondary"
                  disabled={state.busy}
                  onPress={() => controller.scan()}
                />
                <Input
                  label="Camera IP address (if it did not appear)"
                  value={host}
                  onChangeText={setHost}
                  autoCapitalize="none"
                  keyboardType="decimal-pad"
                  autoCorrect={false}
                  maxLength={15}
                />
                <Button
                  label="Find this camera"
                  disabled={!host || state.busy}
                  variant="secondary"
                  onPress={() => controller.scan(host)}
                />
              </>
            ) : (
              <>
                <Text style={bodyStyle}>
                  Choose the computer that will keep watching your shelves. Keep ProcureMate open
                  there and use the same Wi-Fi on this phone.
                </Text>
                {options.data.runtimes.length === 0 ? (
                  <StatePanel
                    title="Connect a facility computer first"
                    description="Install and sign in to ProcureMate Desktop on the computer beside your cameras, then return here."
                    tone="empty"
                  />
                ) : (
                  options.data.runtimes.map((runtime) => (
                    <Card key={runtime.id}>
                      <Text style={[theme.typography.title, { color: theme.colors.text }]}>
                        {runtime.name}
                      </Text>
                      {runtime.state === 'ready' ? (
                        <Button
                          label={state.stage === 'stopped' ? 'Resume setup' : 'Use this computer'}
                          disabled={state.busy}
                          onPress={() => controller.start(runtime.id)}
                        />
                      ) : (
                        <Text style={bodyStyle}>
                          {runtime.state === 'offline'
                            ? 'Open ProcureMate on this computer, then try again.'
                            : 'Update ProcureMate Desktop on this computer, then try again.'}
                        </Text>
                      )}
                    </Card>
                  ))
                )}
                <Button
                  label="Check facility computers"
                  variant="secondary"
                  disabled={state.busy || options.isFetching}
                  onPress={() => void options.refetch()}
                />
                {state.error ? (
                  <Button
                    label="Start again"
                    variant="secondary"
                    disabled={state.busy}
                    onPress={() => controller.restart()}
                  />
                ) : null}
              </>
            )}
            {state.busy ? (
              <Text accessibilityRole="progressbar" style={bodyStyle}>
                Connecting securely…
              </Text>
            ) : null}
          </>
        )}
        {state.stage !== 'saved' ? (
          <Button label="Cancel setup" variant="quiet" onPress={leave} />
        ) : null}
      </ScrollView>
    </AppScreen>
  );
}
