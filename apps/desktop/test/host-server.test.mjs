import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createTcpServer } from 'node:net';
import os from 'node:os';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import WebSocket from 'ws';
import {
  CLIPBOARD_FOCUS_REQUIRED_STATUS,
  CLIPBOARD_REQUEST_HEADER,
  CLIPBOARD_TEXT_PATH,
  MAX_CLIPBOARD_TEXT_BYTES,
} from '../../../libs/protocol/src/clipboard.ts';

const vite = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  ssr: { noExternal: ['@electremote/protocol'] },
});
after(() => vite.close());
const { HostServer } = await vite.ssrLoadModule('/src/main/host-server.ts');
const { HostSettingsStore } = await vite.ssrLoadModule('/src/main/host-settings.ts');
const { selectPreferredInterface } = await vite.ssrLoadModule('/src/main/network-interfaces.ts');

async function createHostFixture(
  t,
  clipboard = { readText: async () => '', writeText: async () => {} },
  getInterfaces = () => ({}),
) {
  t.mock.method(os, 'networkInterfaces', getInterfaces);
  const directory = await mkdtemp(path.join(tmpdir(), 'electremote-host-test-'));
  const settingsPath = path.join(directory, 'host-settings.json');
  const hosts = [];
  t.after(async () => {
    await Promise.all(hosts.map((host) => host.stop()));
    await rm(directory, { recursive: true, force: true });
  });
  return {
    settingsPath,
    open(getStatus = () => 'permission-required', executeKeyboard = async () => null, watchMedia) {
      let controlMode = 'keyboard';
      const mediaController = {
        getStatus,
        refreshStatus: getStatus,
        getControlMode: () => controlMode,
        setControlMode: (mode) => {
          controlMode = mode;
        },
        getKeyboardCapabilities: () => ({ primaryModifier: 'control', textSupport: 'ascii' }),
        executeKeyboard,
      };
      const host = new HostServer(
        fileURLToPath(new URL('../../remote', import.meta.url)),
        mediaController,
        clipboard,
        new HostSettingsStore(settingsPath),
        watchMedia,
      );
      hosts.push(host);
      return host;
    },
  };
}

test('restores control mode after restart', async (t) => {
  const { open } = await createHostFixture(t);
  const first = open();
  assert.equal((await first.start()).controlMode, 'keyboard');
  first.selectControlMode('media-keys');
  await first.stop();

  assert.equal((await open().start()).controlMode, 'media-keys');
});

test('keeps the saved adapter after an IP change but does not choose another adapter', () => {
  const preferred = { id: 'wifi:192.0.2.1', name: 'wifi' };
  const current = { id: 'wifi:192.0.2.2', name: 'wifi', address: '192.0.2.2', localOnly: false };
  const other = {
    id: 'ethernet:192.0.2.3',
    name: 'ethernet',
    address: '192.0.2.3',
    localOnly: false,
  };
  assert.equal(selectPreferredInterface([other, current], preferred).id, current.id);
  assert.equal(selectPreferredInterface([other], preferred).address, '127.0.0.1');
});

test('binds only the selected address, falls back to loopback, and disconnects old sockets', async (t) => {
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((address) => address?.family === 'IPv4' && !address.internal);
  if (!lan) {
    t.skip('Requires one non-loopback IPv4 address.');
    return;
  }
  const onlineInterfaces = { 'test-lan': [lan] };
  let interfaces = onlineInterfaces;
  const { open } = await createHostFixture(t, undefined, () => interfaces);
  const host = open();
  const first = await host.start();
  const address = new URL(first.url);
  const localAddress = loopback(first.url);
  assert.equal(address.hostname, lan.address);
  assert.equal((await fetch(address)).status, 403);
  await assert.rejects(fetch(localAddress));

  const cookie = await pair(first);
  const socketUrl = new URL('/ws', address);
  socketUrl.protocol = 'ws:';
  const socket = new WebSocket(socketUrl, { headers: { Cookie: cookie, Origin: address.origin } });
  t.after(() => socket.terminate());
  await once(socket, 'open');

  const disconnected = once(socket, 'close');
  interfaces = {};
  const local = await host.refreshInterfaces();
  await disconnected;
  assert.equal(local.url, localAddress.href);
  assert.deepEqual(local.interfaces, []);
  assert.equal((await fetch(localAddress)).status, 403);
  await assert.rejects(fetch(address));

  interfaces = onlineInterfaces;
  assert.equal((await host.refreshInterfaces()).url, address.href);
  assert.equal((await fetch(address, { headers: { Cookie: cookie } })).status, 200);
  await assert.rejects(host.selectInterface('loopback:127.0.0.1'), /no longer available/);
  assert.equal(host.getSnapshot().url, address.href);
});

test('remembers each remote access switch without bypassing device-control permission', async (t) => {
  const { open } = await createHostFixture(t);
  let status = 'ready';
  const getStatus = () => status;
  const first = open(getStatus);
  const initial = await first.start();
  assert.deepEqual(initial.remoteAccess, { pointer: false, keyboard: false, clipboard: false });

  first.setPointerEnabled(true);
  first.setKeyboardEnabled(true);
  first.setClipboardEnabled(true);
  await first.stop();

  status = 'permission-required';
  const restarted = open(getStatus);
  const restored = await restarted.start();
  assert.deepEqual(restored.remoteAccess, { pointer: true, keyboard: true, clipboard: true });
  assert.equal(restored.pointerEnabled, false);
  assert.equal(restored.keyboardEnabled, false);
  assert.equal(restored.clipboardEnabled, true);

  restarted.setKeyboardEnabled(false);
  status = 'ready';
  const recovered = restarted.refreshControlStatus();
  assert.equal(recovered.pointerEnabled, true);
  assert.equal(recovered.keyboardEnabled, false);
  await restarted.stop();

  const last = await open(getStatus).start();
  assert.deepEqual(last.remoteAccess, { pointer: true, keyboard: false, clipboard: true });
  assert.equal(last.pointerEnabled, true);
  assert.equal(last.keyboardEnabled, false);
  assert.equal(last.clipboardEnabled, true);
});

test('publishes changed media state only while a paired remote watches in media keys mode', async (t) => {
  const { open } = await createHostFixture(t);
  let emitMediaStatus;
  let starts = 0;
  let stops = 0;
  const host = open(
    () => 'ready',
    undefined,
    (emit) => {
      emitMediaStatus = emit;
      starts++;
      return () => stops++;
    },
  );
  const snapshot = await host.start();
  const cookie = await pair(snapshot);
  const address = new URL(snapshot.url);
  const socketUrl = new URL('/ws', address);
  socketUrl.protocol = 'ws:';
  const socket = new WebSocket(socketUrl, { headers: { Cookie: cookie, Origin: address.origin } });
  t.after(() => socket.terminate());
  await once(socket, 'open');

  const updates = [];
  let nextUpdate = Promise.withResolvers();
  socket.on('message', (data) => {
    const status = JSON.parse(data.toString());
    if (status.type === 'media-status') {
      updates.push(status);
      nextUpdate.resolve(status);
      nextUpdate = Promise.withResolvers();
    }
  });
  const off = { type: 'media-status', enabled: false, volume: null, playback: null };
  const watch = (watching) => socket.send(JSON.stringify({ type: 'watch-media-status', watching }));

  watch(true);
  assert.deepEqual(await nextUpdate.promise, off);
  assert.equal(starts, 0);
  host.selectControlMode('media-keys');
  assert.deepEqual(await nextUpdate.promise, { ...off, enabled: true });
  assert.equal(starts, 1);

  const playing = { playback: 'playing', volume: { level: 43, muted: false } };
  const update = { ...off, ...playing, enabled: true };
  emitMediaStatus(playing);
  assert.deepEqual(await nextUpdate.promise, update);
  const withoutVolume = { ...playing, volume: null };
  const withoutVolumeUpdate = { ...update, ...withoutVolume };
  emitMediaStatus(withoutVolume);
  assert.deepEqual(await nextUpdate.promise, withoutVolumeUpdate);
  emitMediaStatus(withoutVolume);
  watch(false);
  assert.deepEqual(await nextUpdate.promise, off);
  assert.deepEqual(updates, [off, { ...off, enabled: true }, update, withoutVolumeUpdate, off]);
  assert.equal(stops, 1);

  watch(true);
  assert.deepEqual(await nextUpdate.promise, { ...off, enabled: true });
  assert.equal(starts, 2);
  host.selectControlMode('keyboard');
  assert.deepEqual(await nextUpdate.promise, off);
  assert.equal(stops, 2);
});

test('revoking keyboard access interrupts pending typing without blocking host requests', async (t) => {
  const { open } = await createHostFixture(t);
  const typing = Promise.withResolvers();
  const host = open(
    () => 'ready',
    (_request, signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve('disabled'), { once: true });
        typing.resolve();
      }),
  );
  const snapshot = await host.start();
  host.setKeyboardEnabled(true);
  const cookie = await pair(snapshot);
  const address = new URL(snapshot.url);
  const socketUrl = new URL('/ws', address);
  socketUrl.protocol = 'ws:';
  const socket = new WebSocket(socketUrl, { headers: { Cookie: cookie, Origin: address.origin } });
  t.after(() => socket.terminate());
  await once(socket, 'open');

  const requests = new Map();
  socket.on('message', (message) => {
    const result = JSON.parse(message.toString());
    requests.get(result.id)?.(result);
  });
  function send(request) {
    return new Promise((resolve) => {
      requests.set(request.id, resolve);
      socket.send(JSON.stringify(request));
    });
  }

  const pendingText = send({ type: 'keyboard-text', id: 'text', text: 'Some long text.' });
  await typing.promise;
  assert.equal((await fetch(address, { headers: { Cookie: cookie } })).status, 200);
  assert.deepEqual(await send({ type: 'control', id: 'media', command: 'play-pause' }), {
    type: 'control-result',
    id: 'media',
    ok: false,
    error: 'busy',
  });
  host.setKeyboardEnabled(false);
  assert.deepEqual(await pendingText, {
    type: 'keyboard-result',
    id: 'text',
    ok: false,
    error: 'disabled',
  });
});

function loopback(remoteUrl) {
  const url = new URL(remoteUrl);
  url.hostname = '127.0.0.1';
  return url;
}

async function pair(snapshot) {
  const session = await fetch(snapshot.pairingUrl, { redirect: 'manual' });
  assert.equal(session.status, 302);
  assert.equal(session.headers.get('location'), '/');
  const setCookie = session.headers.get('set-cookie');
  assert.match(setCookie, /Expires=.*HttpOnly; SameSite=Lax/);
  return setCookie.split(';', 1)[0];
}

async function setup(t, clipboard) {
  const fixture = await createHostFixture(t, clipboard);
  const host = fixture.open();
  const snapshot = await host.start();
  const cookie = await pair(snapshot);
  const endpoint = new URL(CLIPBOARD_TEXT_PATH, loopback(snapshot.url));
  const headers = { Cookie: cookie, [CLIPBOARD_REQUEST_HEADER]: '1' };
  return {
    host,
    request: (options) => fetch(endpoint, { headers, ...options }),
    write: (body) =>
      fetch(endpoint, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'text/plain' },
        body,
      }),
    cookie,
  };
}

test('a clean bookmark and its cookie survive a new host instance', async (t) => {
  const { open, settingsPath } = await createHostFixture(t);
  const first = open();
  const online = await first.start();
  const address = loopback(online.url);
  assert.equal(address.search, '');
  const pairingAddress = loopback(online.pairingUrl);
  assert.equal((await fetch(pairingAddress, { method: 'HEAD' })).status, 403);
  assert.equal((await fetch(pairingAddress, { headers: { Purpose: 'prefetch' } })).status, 403);
  const cookie = await pair(online);
  assert.notEqual(first.getSnapshot().pairingUrl, online.pairingUrl);
  assert.equal((await fetch(pairingAddress, { redirect: 'manual' })).status, 403);
  assert.equal((await fetch(address, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(address)).status, 403);
  const secondCookie = await pair(first.getSnapshot());
  assert.notEqual(cookie, secondCookie);
  const stored = await readFile(settingsPath, 'utf8');
  assert.equal(JSON.parse(stored).port, online.port);
  assert.ok(!stored.includes(cookie.split('=')[1]));
  await first.stop();

  const restarted = open();
  const newSnapshot = await restarted.start();
  assert.equal(newSnapshot.url, online.url);
  assert.equal((await fetch(address, { headers: { Cookie: cookie } })).status, 200);
  const socketUrl = new URL('/ws', address);
  socketUrl.protocol = 'ws:';
  const socket = new WebSocket(socketUrl, { headers: { Cookie: cookie, Origin: address.origin } });
  await once(socket, 'open');

  const disconnected = once(socket, 'close');
  restarted.resetPairedDevices();
  await disconnected;
  assert.equal((await fetch(address, { headers: { Cookie: cookie } })).status, 403);
  await restarted.stop();
  const afterReset = open();
  assert.equal((await afterReset.start()).url, online.url);
  assert.equal((await fetch(address, { headers: { Cookie: cookie } })).status, 403);
});

test('a port conflict is reported, not silently replaced, and can be retried', async (t) => {
  const { open } = await createHostFixture(t);
  const host = open();
  await host.start();
  const occupied = createTcpServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  try {
    const { port } = occupied.address();
    const conflict = await host.changePort(port);
    assert.deepEqual(conflict, {
      status: 'error',
      port,
      message: `Port ${port} is already in use. Choose another port.`,
    });
    const restarted = open();
    assert.deepEqual(await restarted.start(), conflict);
    await restarted.stop();
    await new Promise((resolve) => occupied.close(resolve));
    const online = await host.changePort(port);
    assert.equal(online.port, port);
    assert.equal(online.status, 'online');
  } finally {
    if (occupied.listening) {
      await new Promise((resolve) => occupied.close(resolve));
    }
  }
});

test('clipboard access requires pairing, explicit requests, and desktop opt-in', async (t) => {
  let reads = 0;
  const { host, request, write, cookie } = await setup(t, {
    readText: async () => {
      reads++;
      return 'desktop';
    },
    writeText: async () => assert.fail('Unexpected write'),
  });
  assert.equal((await request()).status, 403);
  assert.equal((await write('phone')).status, 403);
  host.setClipboardEnabled(true);
  assert.equal((await request({ headers: { Cookie: cookie } })).status, 403);
  assert.equal((await request({ headers: { [CLIPBOARD_REQUEST_HEADER]: '1' } })).status, 403);
  assert.equal(reads, 0);

  const response = await request();
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), 'desktop');
  assert.equal(reads, 1);
  host.setClipboardEnabled(false);
  assert.equal((await request()).status, 403);
});

test('multiline UTF-8 round-trips at the byte limit without replacing clipboard on failure', async (t) => {
  let text = '';
  const { host, request, write } = await setup(t, {
    readText: async () => text,
    writeText: async (value) => {
      text = value;
    },
  });
  host.setClipboardEnabled(true);
  assert.equal((await request()).status, 204);

  const sample = '\uFEFF# Notes\r\nCafé, 東京 and 🙂\n\n';
  const expected = sample + 'a'.repeat(MAX_CLIPBOARD_TEXT_BYTES - Buffer.byteLength(sample));
  assert.equal((await write(expected)).status, 204);
  assert.equal(text, expected);
  const response = await request();
  assert.match(response.headers.get('content-type'), /^text\/plain\b/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(expected));

  assert.equal((await write(`${expected}a`)).status, 413);
  assert.equal((await write(Buffer.from([0xff]))).status, 400);
  assert.equal(text, expected);
  text += 'a';
  assert.equal((await request()).status, 413);
});

test('clipboard requests that need desktop focus do not report success or change the clipboard', async (t) => {
  let text = 'original';
  let focused = false;
  const { host, request, write } = await setup(t, {
    canAccess: () => focused,
    readText: async () => {
      assert.equal(focused, true);
      return text;
    },
    writeText: async (value) => {
      assert.equal(focused, true);
      text = value;
    },
  });
  host.setClipboardEnabled(true);
  assert.equal((await request()).status, CLIPBOARD_FOCUS_REQUIRED_STATUS);
  assert.equal((await write('remote')).status, CLIPBOARD_FOCUS_REQUIRED_STATUS);
  assert.equal(text, 'original');

  focused = true;
  assert.equal(await (await request()).text(), 'original');
  assert.equal((await write('remote')).status, 204);
  assert.equal(text, 'remote');
});

test(
  'disabling sharing invalidates a read that is still in progress',
  { timeout: 5000 },
  async (t) => {
    const started = Promise.withResolvers();
    const contents = Promise.withResolvers();
    const { host, request } = await setup(t, {
      readText: () => {
        started.resolve();
        return contents.promise;
      },
      writeText: async () => assert.fail('Unexpected write'),
    });
    host.setClipboardEnabled(true);
    const response = request();
    await started.promise;
    host.setClipboardEnabled(false);
    host.setClipboardEnabled(true);
    contents.resolve('stale desktop clipboard');
    assert.equal((await response).status, 403);
  },
);
