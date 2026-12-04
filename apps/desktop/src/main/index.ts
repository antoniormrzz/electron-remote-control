import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, clipboard, Menu, MenuItem, nativeImage, screen, Tray } from 'electron';
import type { WebContents } from 'electron';
import { HOST_IPC_CHANNELS, isControlMode, isHostPort } from '../shared/host';
import type { HostSnapshot } from '../shared/host';
import { HostServer } from './host-server';
import { HostSettingsStore } from './host-settings';
import { getLoginStartup, setLoginStartup } from './login-startup';
import { MediaController } from './media-controller';
import { watchSystemMedia } from './system-media';

const rendererUrl = MAIN_WINDOW_VITE_DEV_SERVER_URL
  ? new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).href
  : pathToFileURL(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`)).href;

let mainWindow: BrowserWindow | null = null;
let hostServer: HostServer | null = null;
let tray: Tray | null = null;
let keepRunningOnClose = process.platform === 'win32';
let quitting = false;

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
}

function sendHostSnapshot(snapshot: HostSnapshot): void {
  const contents = mainWindow?.webContents;
  if (contents && !contents.isDestroyed() && contents.getURL() === rendererUrl) {
    contents.send(HOST_IPC_CHANNELS.snapshotChanged, snapshot);
  }
}

function registerHostIpc(contents: WebContents): void {
  function handle(channel: string, listener: (...args: unknown[]) => unknown): void {
    contents.ipc.handle(channel, (event, ...args: unknown[]) => {
      const frame = event.senderFrame;
      if (
        event.sender !== contents ||
        !frame ||
        frame !== contents.mainFrame ||
        frame.url !== rendererUrl
      ) {
        throw new Error('Electremote desktop IPC received an untrusted sender.');
      }
      return listener(...args);
    });
  }

  handle(HOST_IPC_CHANNELS.getSnapshot, () => hostServer?.getSnapshot() ?? { status: 'starting' });
  handle(HOST_IPC_CHANNELS.refreshInterfaces, async () => {
    await hostServer?.refreshInterfaces();
  });
  handle(HOST_IPC_CHANNELS.selectInterface, async (id) => {
    if (typeof id !== 'string' || !hostServer) {
      throw new Error('Invalid network interface selection.');
    }

    await hostServer.selectInterface(id);
  });
  handle(HOST_IPC_CHANNELS.selectControlMode, (mode) => {
    if (!isControlMode(mode) || !hostServer) {
      throw new Error('Invalid control mode selection.');
    }

    hostServer.selectControlMode(mode);
  });
  handle(HOST_IPC_CHANNELS.setPointerEnabled, (enabled) => {
    if (typeof enabled !== 'boolean' || !hostServer) {
      throw new Error('Invalid phone touchpad setting.');
    }

    hostServer.setPointerEnabled(enabled);
  });
  handle(HOST_IPC_CHANNELS.setKeyboardEnabled, (enabled) => {
    if (typeof enabled !== 'boolean' || !hostServer) {
      throw new Error('Invalid phone keyboard setting.');
    }

    hostServer.setKeyboardEnabled(enabled);
  });
  handle(HOST_IPC_CHANNELS.setClipboardEnabled, (enabled) => {
    if (typeof enabled !== 'boolean' || !hostServer) {
      throw new Error('Invalid clipboard sharing setting.');
    }

    hostServer.setClipboardEnabled(enabled);
  });
  handle(HOST_IPC_CHANNELS.copyUrl, async () => {
    const snapshot = hostServer?.getSnapshot();
    if (snapshot?.status !== 'online' || snapshot.localOnly) {
      return false;
    }

    await clipboard.writeText(snapshot.url);
    return true;
  });
  handle(HOST_IPC_CHANNELS.copyPairingUrl, async () => {
    const snapshot = hostServer?.getSnapshot();
    if (snapshot?.status !== 'online' || snapshot.localOnly) {
      return false;
    }

    await clipboard.writeText(snapshot.pairingUrl);
    return true;
  });
  handle(HOST_IPC_CHANNELS.changePort, async (port) => {
    if (!isHostPort(port) || !hostServer) {
      throw new Error('Enter a port between 1024 and 65535.');
    }
    const snapshot = await hostServer.changePort(port);
    return snapshot.status === 'online' ? snapshot.port : null;
  });
  handle(HOST_IPC_CHANNELS.resetPairedDevices, () => {
    if (!hostServer) {
      throw new Error('The host is unavailable.');
    }
    hostServer.resetPairedDevices();
  });
  handle(HOST_IPC_CHANNELS.getLoginStartup, () => getLoginStartup(app));
  handle(HOST_IPC_CHANNELS.setLoginStartup, (enabled) => {
    if (typeof enabled !== 'boolean') {
      throw new Error('Invalid start at login setting.');
    }
    return setLoginStartup(app, enabled);
  });
}

function getRemoteAssetsPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'remote')
    : path.resolve(app.getAppPath(), '../remote/dist');
}

function getPackagedRobotBinaryPath(): string | undefined {
  return app.isPackaged ? path.join(process.resourcesPath, 'robotjs', 'node.napi.node') : undefined;
}

function getAppIconPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'icon.png')
    : path.resolve(app.getAppPath(), 'assets/icon.png');
}

function createMainWindow(): void {
  // Wayland does not provide global cursor or window coordinates.
  const useGlobalPosition = process.platform !== 'linux';
  const { workArea } = useGlobalPosition
    ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    : screen.getPrimaryDisplay();
  const width = Math.min(960, workArea.width);
  const height = Math.min(680, workArea.height);
  const position = useGlobalPosition
    ? {
        x: workArea.x + Math.floor((workArea.width - width) / 2),
        y: workArea.y + Math.floor((workArea.height - height) / 2),
      }
    : {};

  mainWindow = new BrowserWindow({
    width,
    height,
    ...position,
    minWidth: Math.min(720, width),
    minHeight: Math.min(560, height),
    backgroundColor: '#181a17',
    ...(process.platform === 'linux' ? { icon: getAppIconPath() } : {}),
    show: false,
    title: 'Electremote',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const contents = mainWindow.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => {
    if (event.url !== rendererUrl) {
      event.preventDefault();
    }
  });
  registerHostIpc(contents);
  void mainWindow.loadURL(rendererUrl);
}

function showMainWindow(): void {
  if (quitting) {
    return;
  }
  if (!mainWindow) {
    createMainWindow();
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
}

function createTray(): void {
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    return;
  }

  const icon = nativeImage.createFromPath(getAppIconPath());
  if (icon.isEmpty()) {
    console.error('Unable to load the Electremote tray icon.');
    return;
  }

  try {
    tray = new Tray(icon.resize({ width: 32, height: 32 }));
  } catch (error) {
    console.error('Unable to create the Electremote tray icon.', error);
    return;
  }

  const menu = new Menu();
  menu.append(new MenuItem({ label: 'Show Electremote', click: showMainWindow }));
  // A Linux desktop may not display the icon even if Electron creates it.
  if (process.platform === 'linux') {
    menu.append(
      new MenuItem({
        label: 'Keep running when the window closes',
        type: 'checkbox',
        click: (item) => {
          keepRunningOnClose = item.checked;
          tray?.setContextMenu(menu);
        },
      }),
    );
  }
  menu.append(new MenuItem({ type: 'separator' }));
  menu.append(new MenuItem({ label: 'Quit Electremote', click: () => app.quit() }));

  tray.setToolTip('Electremote');
  tray.setContextMenu(menu);
  tray.on('click', showMainWindow);
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.antoniormrzz.electremote');
}

if (hasSingleInstanceLock) {
  void app.whenReady().then(() => {
    const mediaController = new MediaController(getPackagedRobotBinaryPath());
    mediaController.initialize();

    if (process.platform === 'win32') {
      // RobotJS caches the virtual desktop bounds used for pointer movement.
      const refreshPointerScreenMetrics = () => mediaController.refreshPointerScreenMetrics();
      screen.on('display-added', refreshPointerScreenMetrics);
      screen.on('display-removed', refreshPointerScreenMetrics);
      screen.on('display-metrics-changed', (_event, _display, changedMetrics) => {
        if (changedMetrics.some((metric) => metric !== 'workArea')) {
          refreshPointerScreenMetrics();
        }
      });
    }

    const hostSettings = new HostSettingsStore(
      path.join(app.getPath('userData'), 'host-settings.json'),
    );
    const usesWaylandClipboard =
      process.platform === 'linux' &&
      process.env.XDG_SESSION_TYPE === 'wayland' &&
      app.commandLine.getSwitchValue('ozone-platform') !== 'x11';
    hostServer = new HostServer(
      getRemoteAssetsPath(),
      mediaController,
      {
        readText: () => clipboard.readText(),
        writeText: (text) => clipboard.writeText(text),
        canAccess: () => !usesWaylandClipboard || mainWindow?.isFocused() === true,
      },
      hostSettings,
      (update) =>
        watchSystemMedia(
          path.join(
            app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources'),
            'media-status',
          ),
          update,
        ),
    );
    hostServer.subscribe((snapshot) => {
      sendHostSnapshot(snapshot);
      if (snapshot.status === 'error') {
        console.error(`Host failed to start: ${snapshot.message}`);
      }
      if (!app.isPackaged && snapshot.status === 'online') {
        console.info(`Remote available at ${snapshot.url} (${snapshot.connectionCount} connected)`);
      }
    });
    createMainWindow();
    createTray();
    void hostServer.start();

    app.on('activate', showMainWindow);
    app.on('second-instance', showMainWindow);
  });
}

app.on('before-quit', (event) => {
  if (!hostServer) {
    return;
  }

  event.preventDefault();
  if (quitting) {
    return;
  }

  quitting = true;
  void hostServer
    .stop()
    .catch((error: unknown) => console.error('Unable to stop the Electremote host.', error))
    .finally(() => {
      hostServer = null;
      app.quit();
    });
});

app.on('will-quit', () => {
  tray?.destroy();
  tray = null;
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !(tray && keepRunningOnClose)) {
    app.quit();
  }
});
