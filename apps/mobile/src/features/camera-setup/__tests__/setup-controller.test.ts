import { SetupController, type SetupDependencies } from '../setup-controller';

const id = '11111111-1111-4111-8111-111111111111';
const camera = {
  id: '22222222-2222-4222-8222-222222222222',
  key: 'camera-key',
  ip: '192.168.1.3',
  brand: 'Tapo',
  model: 'C110',
  needs_credentials: true,
};
const roomId = '33333333-3333-4333-8333-333333333333';
const box = { x: 0.1, y: 0.2, width: 0.5, height: 0.5 };
const session = {
  id,
  agent_id: id,
  state: 'ready' as const,
  expires_at: new Date(Date.now() + 240_000).toISOString(),
  endpoint: { address: '192.168.1.2', port: 23456, certificate_sha256: 'a'.repeat(64) },
  prepared: null,
  committed_camera_id: null,
};

function setup() {
  const committed = {
    ...session,
    state: 'committed' as const,
    endpoint: null,
    committed_camera_id: camera.id,
    prepared: { camera_id: camera.id, room_id: roomId, monitoring_box: box },
  };
  const dependencies: SetupDependencies = {
    cloud: {
      start: jest.fn().mockResolvedValue({ session, assertion: 'a'.repeat(64) }),
      read: jest.fn().mockResolvedValue(session),
      commit: jest.fn().mockResolvedValue(committed),
      revoke: jest.fn().mockResolvedValue({ ...session, state: 'revoked' }),
    },
    local: {
      open: jest.fn().mockResolvedValue(id),
      close: jest.fn().mockResolvedValue(undefined),
      request: jest.fn().mockImplementation(async (_id, operation) => {
        if (operation === 'authorize') return { token: 't'.repeat(43) };
        if (operation === 'cameras') return { cameras: [camera] };
        if (operation === 'credentials') return { ok: true, preview_started: true };
        if (operation === 'preview') return 'data:image/jpeg;base64,c3ludGhldGlj';
        return { ok: true };
      }),
    },
    store: {
      read: jest.fn().mockResolvedValue(null),
      write: jest.fn().mockResolvedValue(undefined),
      clear: jest.fn().mockResolvedValue(undefined),
    },
    request: () => ({ request_id: id, agent_id: id, nonce: 'b'.repeat(64) }),
    wait: jest.fn().mockResolvedValue(undefined),
  };
  return { controller: new SetupController(dependencies), dependencies, committed };
}

test('persists the retry key before arming and sends login only through the local connection', async () => {
  const { controller, dependencies } = setup();
  await controller.start(id);
  expect(dependencies.store.write).toHaveBeenCalled();
  expect(jest.mocked(dependencies.store.write).mock.invocationCallOrder[0]).toBeLessThan(
    jest.mocked(dependencies.cloud.start).mock.invocationCallOrder[0]!,
  );
  await controller.checkLogin(camera, 'synthetic-user', 'synthetic-password');
  expect(dependencies.local.request).toHaveBeenCalledWith(
    id,
    'credentials',
    { key: camera.key, username: 'synthetic-user', password: 'synthetic-password' },
    't'.repeat(43),
  );
  expect(JSON.stringify(jest.mocked(dependencies.cloud.start).mock.calls)).not.toContain(
    'synthetic-password',
  );
  expect(JSON.stringify(controller.snapshot())).not.toContain('synthetic-password');
  controller.pause();
});

test('a fresh preview precedes prepare and only the cloud commit can finish', async () => {
  const { controller, dependencies } = setup();
  await controller.start(id);
  await controller.checkLogin(camera, 'user', 'password');
  await controller.save(roomId, box);
  expect(dependencies.local.request).toHaveBeenCalledWith(
    id,
    'prepare',
    { key: camera.key, room_id: roomId, monitoring_box: box },
    't'.repeat(43),
  );
  expect(dependencies.cloud.commit).toHaveBeenCalledTimes(1);
  expect(controller.snapshot().stage).toBe('saved');
  expect(controller.snapshot().frame).toBeNull();
  expect(dependencies.local.close).toHaveBeenCalledWith(id);
});

test('lost commit response is resolved from its receipt without sending another activation', async () => {
  const { controller, dependencies, committed } = setup();
  jest.mocked(dependencies.cloud.commit).mockRejectedValueOnce(new Error('network'));
  await controller.start(id);
  await controller.checkLogin(camera, 'user', 'password');
  jest.mocked(dependencies.cloud.read).mockResolvedValue(committed);
  await controller.save(roomId, box);
  expect(controller.snapshot().stage).toBe('saved');
  expect(dependencies.cloud.commit).toHaveBeenCalledTimes(1);
});

test('missing fresh video prevents preparation and removes the previous picture', async () => {
  const { controller, dependencies } = setup();
  await controller.start(id);
  await controller.checkLogin(camera, 'user', 'password');
  jest.mocked(dependencies.local.request).mockRejectedValue(new Error('interrupted'));
  await controller.save(roomId, box);
  expect(dependencies.cloud.commit).not.toHaveBeenCalled();
  expect(controller.snapshot().frame).toBeNull();
  controller.pause();
});

test('background cancellation discards a late preview and cannot save', async () => {
  const { controller, dependencies } = setup();
  await controller.start(id);
  await controller.checkLogin(camera, 'user', 'password');
  let resolve!: (value: unknown) => void;
  jest.mocked(dependencies.local.request).mockReturnValue(
    new Promise((accept) => {
      resolve = accept;
    }),
  );
  const refreshing = controller.refreshPreview();
  controller.pause();
  resolve('data:image/jpeg;base64,c3ludGhldGlj');
  await refreshing;
  await controller.save(roomId, box);
  expect(controller.snapshot().frame).toBeNull();
  expect(dependencies.cloud.commit).not.toHaveBeenCalled();
});

test('a native connection opened after cancellation is closed by its unique handle', async () => {
  const { controller, dependencies } = setup();
  let finishOpen!: (value: string) => void;
  jest.mocked(dependencies.local.open).mockReturnValue(
    new Promise((resolve) => {
      finishOpen = resolve;
    }),
  );
  const starting = controller.start(id);
  for (let i = 0; i < 10 && !jest.mocked(dependencies.local.open).mock.calls.length; i += 1)
    await Promise.resolve();
  controller.pause();
  finishOpen('late-client-handle');
  await starting;
  expect(dependencies.local.close).toHaveBeenCalledWith('late-client-handle');
});

test('an old display timer cannot clear a newer decoded preview', async () => {
  const { controller } = setup();
  await controller.start(id);
  await controller.checkLogin(camera, 'user', 'password');
  const previous = controller.snapshot().frameRevision;
  await controller.refreshPreview();
  controller.expirePreview(previous);
  expect(controller.snapshot().frame).not.toBeNull();
  controller.expirePreview(controller.snapshot().frameRevision);
  expect(controller.snapshot().frame).toBeNull();
  controller.pause();
});

test('restart recognizes a committed receipt instead of starting another setup', async () => {
  const { controller, dependencies, committed } = setup();
  await controller.start(id);
  jest.mocked(dependencies.cloud.revoke).mockResolvedValue(committed);
  await controller.restart();
  expect(controller.snapshot().stage).toBe('saved');
  expect(dependencies.cloud.start).toHaveBeenCalledTimes(1);
  expect(dependencies.cloud.commit).not.toHaveBeenCalled();
});

test('restart is serialized and cancellation prevents a late revoke from reopening setup', async () => {
  const { controller, dependencies } = setup();
  await controller.start(id);
  let finish!: (value: typeof session) => void;
  jest.mocked(dependencies.cloud.revoke).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const restarting = controller.restart();
  await controller.restart();
  expect(dependencies.cloud.revoke).toHaveBeenCalledTimes(1);
  controller.pause();
  finish(session);
  await restarting;
  expect(controller.snapshot().stage).toBe('stopped');
  expect(dependencies.cloud.start).toHaveBeenCalledTimes(1);
});
