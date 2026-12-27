import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UseTtsPlayerReturn } from '../hooks/useTtsPlayer';
import { toast } from '../store/toastStore';
import type { CharacterProfile } from '../utils/characterTypes';
import type { getTranslation } from '../utils/i18n';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { TtsInstaller } from './TtsInstaller';

interface Props {
  player: UseTtsPlayerReturn;
  t: ReturnType<typeof getTranslation>;
  character: CharacterProfile | null;
  charactersEnabled: boolean;
}

function ServerLog({ player, t, close }: Pick<Props, 'player' | 't'> & { close: () => void }) {
  const { titleId, dialogProps } = useSettingsDialog(close);
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-overlay p-6" onClick={close}>
      <div
        {...dialogProps} onClick={(event) => event.stopPropagation()}
        className="flex max-h-[75vh] w-full max-w-3xl flex-col rounded-2xl border border-line bg-base p-4 text-xs text-fg shadow-xl"
      >
        <div className="flex items-center gap-3 border-b border-line pb-3">
          <h2 id={titleId} className="flex-1 font-semibold">
            {t.ttsServerLogTitle.replace('{{count}}', String(player.serverLog.length))}
          </h2>
          <button type="button" onClick={close} className="rounded-md px-2 py-1 hover:bg-hover">{t.appModalClose}</button>
          <button type="button" onClick={player.clearServerLog} className="rounded-md px-2 py-1 text-fg-muted hover:bg-hover">
            {t.ttsClearLog}
          </button>
        </div>
        <div className="min-h-24 overflow-y-auto whitespace-pre-wrap break-words pt-3 font-mono leading-relaxed">
          {player.lastError && <div className="mb-2 text-danger">{player.lastError}</div>}
          {!player.serverLog.length && <div className="text-fg-muted">{t.ttsNoLog}</div>}
          {player.serverLog.map((entry, i) => (
            <div key={i} className={entry.stream === 'stderr' ? 'text-warn' : entry.stream === 'system' ? 'text-info' : undefined}>
              {entry.line}
            </div>
          ))}
        </div>
      </div>
    </div>,
    document.body
  );
}

function useServerWarnings({ player, character, charactersEnabled, t }: Props) {
  const { serverStatus, serverDevice, serverModelVersion, serverHalfPrecision } = player;
  const auto = Boolean(charactersEnabled && character?.voice?.enabled && character.voice.referenceSamplePath);
  const last = useRef('');
  useEffect(() => {
    let warning = '';
    if (auto && serverStatus === 'stopped') warning = t.voiceWarmupServerNotRunning;
    if (serverStatus === 'running') {
      const notes: string[] = [];
      if (serverModelVersion && serverModelVersion !== 'v4') {
        notes.push(t.ttsWarnModelVersion.replace('{{version}}', serverModelVersion));
      }
      if (serverDevice === 'cpu') notes.push(t.ttsWarnCpu);
      else if (serverDevice && !serverHalfPrecision) notes.push(t.ttsWarnNoHalf);
      if (notes.length) warning = t.ttsPerfWarning.replace('{{details}}', notes.join(' · '));
    }
    if (warning && last.current !== warning) toast.warning(warning, { durationMs: 10_000 });
    last.current = warning;
  }, [auto, serverStatus, serverDevice, serverModelVersion, serverHalfPrecision, t]);
}

export function TtsPanel(props: Props) {
  const { player, character, charactersEnabled, t } = props;
  const { serverLog, lastError, isPlaying, serverStatus } = player;
  const [installer, setInstaller] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [checking, setChecking] = useState(false);
  const pending = useRef(false);
  const running = serverStatus === 'running';
  const starting = serverStatus === 'starting' || checking;
  const count = String(serverLog.length);
  useServerWarnings(props);

  useEffect(() => () => { pending.current = false; }, []);

  async function activate() {
    if (!character || !charactersEnabled || pending.current || starting) return;
    if (isPlaying) return player.stop();
    if (running) return setShowLog(true);
    pending.current = true;
    setChecking(true);
    const status = await player.refreshInstalled();
    if (!pending.current) return;
    pending.current = false;
    setChecking(false);
    if (!status) return toast.error(t.ttsCheckFailed);
    if (!status.installed) return setInstaller(true);
    const voice = character.voice;
    player.startServer('v4', voice?.useFineTuned !== false ? voice?.fineTunedModelPath : '');
  }

  function label() {
    if (!charactersEnabled) return t.voiceNeedsCharactersFeature;
    if (!character) return t.voiceNoCharacterHint;
    if (starting) return t.ttsServerStarting;
    if (isPlaying) return t.ttsStop;
    if (running) return t.ttsViewLog.replace('{{count}}', count);
    return player.installed === false ? t.ttsNotInstalled : t.ttsClickToStart;
  }

  const stateColor = serverStatus === 'error' ? 'text-danger' : running ? 'text-ok' : starting ? 'text-info' : 'text-fg-muted';
  return (
    <div className="relative flex shrink-0 items-center gap-1">
      <button
        type="button" onClick={() => void activate()} disabled={!charactersEnabled || !character || starting}
        title={label()} aria-label={label()} aria-busy={starting}
        className={`rounded-lg p-1.5 hover:bg-hover disabled:opacity-60 ${stateColor} ${isPlaying || starting ? 'animate-pulse' : ''}`}
      >
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 6a9 9 0 0 1 0 12M16 8a5 5 0 0 1 0 8M7 8l4-4v16l-4-4H3V8z" />
        </svg>
      </button>
      {isPlaying && (
        <>
          <button type="button" onClick={player.skip} title={t.ttsSkip} aria-label={t.ttsSkip} className="rounded-lg p-1.5 text-fg-muted hover:bg-hover">
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="m8 4 8 8-8 8M17 4v16" />
            </svg>
          </button>
          <input
            type="range" min={0} max={100} value={Math.round(player.volume * 100)}
            onChange={(e) => player.setVolume(Number(e.target.value) / 100)}
            aria-label={t.ttsVolume} title={t.ttsVolume} className="w-16 accent-accent"
          />
        </>
      )}
      {(lastError || (starting && serverLog.length > 0)) && (
        <div className="absolute bottom-full left-0 z-30 mb-2 max-h-56 w-[min(22rem,60vw)] overflow-auto rounded-xl border border-line bg-raised p-3 text-xs shadow-lg">
          {lastError && (
            <div className="mb-2 flex items-start gap-2 text-danger">
              <span role="alert" className="flex-1 whitespace-pre-wrap break-words">{lastError}</span>
              <button type="button" aria-label={t.appModalClose} onClick={player.clearError}>×</button>
            </div>
          )}
          {starting && serverLog.slice(-4).map(({ line }, i) => (
            <p key={i} className="break-words font-mono text-[11px] text-fg-muted">{line}</p>
          ))}
          <button type="button" className="text-accent-text hover:underline" onClick={() => setShowLog(true)}>
            {t.ttsViewFullLog.replace('{{count}}', count)}
          </button>
        </div>
      )}
      {showLog && <ServerLog player={player} t={t} close={() => setShowLog(false)} />}
      {installer && createPortal(
        <TtsInstaller onClose={() => { setInstaller(false); void player.refreshInstalled(); }} />,
        document.body
      )}
    </div>
  );
}
