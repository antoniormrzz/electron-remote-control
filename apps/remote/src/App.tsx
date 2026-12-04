import type { LucideIcon } from 'lucide-react';
import { useState } from 'react';
import {
  FastForward,
  LoaderCircle,
  Pause,
  Play,
  Rewind,
  Volume1,
  Volume2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { CONTROL_COMMANDS } from '@electremote/protocol';
import type { ControlCommand } from '@electremote/protocol';
import { Clipboard } from './Clipboard';
import { Keyboard } from './Keyboard';
import { Touchpad } from './Touchpad';
import { useHostConnection } from './useHostConnection';

interface CommandDetails {
  label: string;
  icon: LucideIcon;
}

const COMMAND_DETAILS = {
  'play-pause': { label: 'Play / pause', icon: Pause },
  'volume-up': { label: 'Volume up', icon: Volume2 },
  'volume-down': { label: 'Volume down', icon: Volume1 },
  rewind: { label: 'Rewind', icon: Rewind },
  'fast-forward': { label: 'Fast-forward', icon: FastForward },
} satisfies Record<ControlCommand, CommandDetails>;

export function App() {
  const [view, setView] = useState<'media' | 'touchpad' | 'keyboard' | 'clipboard'>('media');
  const {
    state: connectionState,
    pendingCommands,
    pointerEnabled,
    pointerHolding,
    keyboard,
    clipboardEnabled,
    mediaStatus,
    sendControl,
    sendPointer,
    sendKeyboard,
  } = useHostConnection(view === 'media');
  const connected = connectionState === 'connected';
  const activeMedia = connected && mediaStatus?.enabled ? mediaStatus : null;
  const playback = activeMedia?.playback ?? null;
  const touchpadAvailable = connected && pointerEnabled;
  const activeKeyboard = connected && keyboard?.enabled ? keyboard : null;
  const touchpadVisible = touchpadAvailable && view === 'touchpad';
  const keyboardVisible = view === 'keyboard' ? activeKeyboard : null;
  const clipboardAvailable = connected && clipboardEnabled;
  const clipboardVisible = clipboardAvailable && view === 'clipboard';
  const switchable = touchpadAvailable || activeKeyboard || clipboardAvailable;
  const ConnectionIcon = connected
    ? Wifi
    : connectionState === 'unavailable'
      ? WifiOff
      : LoaderCircle;
  const connectionLabel = {
    connected: 'Connected',
    connecting: 'Connecting',
    reconnecting: 'Reconnecting',
    unavailable: 'Host unavailable',
  }[connectionState];

  return (
    <main className="remote-shell">
      <header className="remote-header">
        <div>
          <p className="eyebrow">Electremote</p>
          <h1>Media control</h1>
        </div>
        <div className={`connection-status connection-status--${connectionState}`} role="status">
          <ConnectionIcon
            className={!connected && connectionState !== 'unavailable' ? 'spin' : undefined}
            aria-hidden="true"
            size={18}
            strokeWidth={2.25}
          />
          <span>{connectionLabel}</span>
        </div>
      </header>

      <div className={switchable ? 'remote-views remote-views--switchable' : 'remote-views'}>
        {switchable && (
          <nav className="view-switch" aria-label="Remote views">
            {(touchpadVisible || keyboardVisible || clipboardVisible) && (
              <button className="view-button" type="button" onClick={() => setView('media')}>
                Back to media controls
              </button>
            )}
            {touchpadAvailable && !touchpadVisible && (
              <button className="view-button" type="button" onClick={() => setView('touchpad')}>
                Open touchpad
              </button>
            )}
            {activeKeyboard && !keyboardVisible && (
              <button className="view-button" type="button" onClick={() => setView('keyboard')}>
                Open keyboard
              </button>
            )}
            {clipboardAvailable && !clipboardVisible && (
              <button className="view-button" type="button" onClick={() => setView('clipboard')}>
                Open clipboard
              </button>
            )}
          </nav>
        )}
        {touchpadVisible ? (
          <Touchpad holding={pointerHolding} sendPointer={sendPointer} />
        ) : keyboardVisible ? (
          <Keyboard status={keyboardVisible} sendKeyboard={sendKeyboard} />
        ) : clipboardVisible ? (
          <Clipboard />
        ) : (
          <section className="control-pad" aria-label="Media controls">
            {CONTROL_COMMANDS.map((command) => {
              const details = COMMAND_DETAILS[command];
              const playPause = command === 'play-pause';
              const Icon = playPause && playback && playback !== 'playing' ? Play : details.icon;
              const label =
                playPause && playback ? (playback === 'playing' ? 'Pause' : 'Play') : details.label;

              return (
                <button
                  className={`control control--${command}`}
                  type="button"
                  key={command}
                  disabled={!connected || pendingCommands.has(command)}
                  aria-busy={pendingCommands.has(command)}
                  onClick={() => sendControl(command)}
                >
                  {playPause && activeMedia && !playback ? (
                    <span className="play-pause-symbol" aria-hidden="true">
                      <Play size={20} />
                      <Pause size={20} />
                    </span>
                  ) : (
                    <Icon aria-hidden="true" size={28} strokeWidth={1.9} />
                  )}
                  <span>{label}</span>
                </button>
              );
            })}
            {activeMedia?.volume && (
              <div className="system-volume">
                <span>System volume</span>
                <meter
                  aria-label="System volume"
                  max={Math.max(100, activeMedia.volume.level)}
                  value={activeMedia.volume.level}
                />
                <span>
                  {activeMedia.volume.muted ? 'Muted · ' : ''}
                  {activeMedia.volume.level}%
                </span>
              </div>
            )}
          </section>
        )}
      </div>
    </main>
  );
}
