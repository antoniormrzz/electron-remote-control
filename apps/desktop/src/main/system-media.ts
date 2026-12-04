import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { isMediaStatus } from '@electremote/protocol';
import type { MediaStatus, PlaybackStatus, SystemVolume } from '@electremote/protocol';

type MediaReading = Pick<MediaStatus, 'playback' | 'volume'>;
export type WatchSystemMedia = (listener: (reading: MediaReading) => void) => () => void;

const run = promisify(execFile);
const commandEnv = { ...process.env, LC_ALL: 'C' };

function watchCommand(
  command: string,
  args: string[],
  signal: AbortSignal,
  onLine: (line: string) => void,
  onExit: () => void,
): void {
  const child = spawn(command, args, {
    env: commandEnv,
    signal,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  // The close event handles failed launches as well as normal exits.
  child.on('error', () => {});
  createInterface({ input: child.stdout, crlfDelay: Infinity })
    .on('error', () => {})
    .on('line', (line) => {
      if (!signal.aborted) {
        onLine(line);
      }
    });
  child.once('close', () => {
    if (!signal.aborted) {
      onExit();
    }
  });
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
}

async function readPulseVolume(signal: AbortSignal): Promise<SystemVolume | null> {
  try {
    const options = { env: commandEnv, signal, timeout: 2_000 };
    const [volume, mute] = await Promise.all([
      run('pactl', ['get-sink-volume', '@DEFAULT_SINK@'], options),
      run('pactl', ['get-sink-mute', '@DEFAULT_SINK@'], options),
    ]);
    const levels = [...volume.stdout.matchAll(/(\d+)%/g)].map((match) => Number(match[1]));
    if (levels.length > 0 && /^Mute: (yes|no)\s*$/.test(mute.stdout)) {
      return { level: Math.max(...levels), muted: mute.stdout.startsWith('Mute: yes') };
    }
  } catch {
    // The audio server may be unavailable or there may be no default output.
  }
  return null;
}

function watchLinuxMedia(
  signal: AbortSignal,
  update: (reading: Partial<MediaReading>) => void,
): void {
  let volumeTimer: ReturnType<typeof setTimeout> | undefined;
  let volumeRead: AbortController | undefined;
  const cancelVolumeRead = () => {
    clearTimeout(volumeTimer);
    volumeRead?.abort();
  };
  const refreshVolume = () => {
    cancelVolumeRead();
    volumeTimer = setTimeout(() => {
      const controller = new AbortController();
      volumeRead = controller;
      void readPulseVolume(controller.signal).then((volume) => {
        if (!controller.signal.aborted && !signal.aborted) {
          update({ volume });
        }
      });
    }, 80);
  };
  signal.addEventListener('abort', cancelVolumeRead, { once: true });
  watchCommand(
    'pactl',
    ['subscribe'],
    signal,
    (line) => {
      if (/ on (sink #|server\b)/.test(line)) {
        refreshVolume();
      }
    },
    () => {
      cancelVolumeRead();
      update({ volume: null });
    },
  );
  refreshVolume();

  watchCommand(
    'playerctl',
    ['--follow', 'status'],
    signal,
    (line) => {
      const status = line.trim().toLowerCase();
      const playback: PlaybackStatus | null =
        status === 'playing' || status === 'paused' || status === 'stopped' ? status : null;
      update({ playback });
    },
    () => update({ playback: null }),
  );
}

export function watchSystemMedia(
  resourceDirectory: string,
  listener: (reading: MediaReading) => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let reading: MediaReading = { volume: null, playback: null };
  const update = (change: Partial<MediaReading>) => {
    if (!signal.aborted) {
      reading = { ...reading, ...change };
      listener(reading);
    }
  };

  switch (process.platform) {
    case 'darwin':
      watchCommand(
        path.join(resourceDirectory, 'macos-volume'),
        [],
        signal,
        (line) => {
          const status = {
            type: 'media-status',
            enabled: true,
            playback: null,
            volume: parseLine(line),
          };
          if (isMediaStatus(status)) {
            update({ volume: status.volume });
          }
        },
        () => update({ volume: null }),
      );
      break;
    case 'linux':
      watchLinuxMedia(signal, update);
      break;
    case 'win32':
      void readFile(path.join(resourceDirectory, 'windows-media.ps1'), 'utf8')
        .then((script) => {
          if (signal.aborted) {
            return;
          }
          const powerShell = path.join(
            process.env.SystemRoot ?? 'C:\\Windows',
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe',
          );
          const command = Buffer.from(script, 'utf16le').toString('base64');
          watchCommand(
            powerShell,
            ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
            signal,
            (line) => {
              const value = parseLine(line);
              if (value && typeof value === 'object') {
                const status = { ...value, type: 'media-status', enabled: true };
                if (isMediaStatus(status)) {
                  update({ volume: status.volume, playback: status.playback });
                }
              }
            },
            () => update({ volume: null, playback: null }),
          );
        })
        .catch(() => update({ volume: null, playback: null }));
      break;
  }

  return () => controller.abort();
}
