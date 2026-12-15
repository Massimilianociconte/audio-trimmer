import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildPlan,
  buildVirtualSegmentName,
  cutsFromEqualPlan,
} from './lib/segments.js';
import {
  buildExportArgs,
  buildSegmentFileName,
  canFastCopy,
  describeFfmpegFailure,
  detectAudioContainer,
  estimateExportBytes,
  getExportFormat,
  isFastCopyIncompatibleError,
  naturalCopyFormat,
  sanitizeFileName,
} from './lib/export.js';
import {
  HEAVY_INPUT_BYTES,
  adviseExportStrategy,
  clearCheckpoint,
  createZipBlobWriter,
  createZipStreamWriter,
  getExportCapabilities,
  readCheckpoint,
  writeBlobToFileHandle,
  writeCheckpoint,
  yieldToUI,
} from './lib/streamExport.js';
import { useWakeLock } from './hooks/useWakeLock.js';
import { useBackgroundWork } from './hooks/useBackgroundWork.js';
import {
  clamp,
  formatBytes,
  formatClock,
  getExtension,
  parseTimeInput,
  stripExtension,
} from './lib/time.js';
import { readAudioDurationFromBrowser } from './lib/audioMetadata.js';
import { WaveformEditor } from './components/WaveformEditor.jsx';
import { NativeAudioPreview } from './components/NativeAudioPreview.jsx';
import {
  ActivityDock,
  EngineChip,
  LoadingBar,
  StepsBar,
  StickyExportBar,
  describeEngine,
} from './components/ProgressBars.jsx';
import { PlayerControls, RATE_PRESETS } from './components/PlayerControls.jsx';
import { BookmarksPanel } from './components/BookmarksPanel.jsx';
import { AutomationPanel } from './components/AutomationPanel.jsx';
import { ExportPanel } from './components/ExportPanel.jsx';
import { Recorder } from './components/Recorder.jsx';
import { ProjectLibrary } from './components/ProjectLibrary.jsx';
import { runFfmpeg, runFfprobe, safeDelete, useFfmpegEngine } from './hooks/useFfmpegEngine.js';
import {
  KEYBOARD_HINTS,
  useKeyboardShortcuts,
} from './hooks/useKeyboardShortcuts.js';
import {
  buildSilenceDetectFilter,
  parseSilenceLog,
  silencesToCutPoints,
} from './lib/silence.js';
import {
  CLEANUP_PRESETS,
  buildCleanupFilter,
  buildCleanupOutputArgs,
  cleanupChangesTimeline,
  estimateCleanupSeconds,
  getCleanupPreset,
} from './lib/cleanup.js';
import {
  deleteProject as deleteStoredProject,
  listProjects,
  loadProject as loadStoredProject,
  renameProject as renameStoredProject,
  saveProject as saveStoredProject,
} from './lib/storage.js';
import {
  decideAudioAcceptance,
  parseFfmpegInputLog,
  parseProbeJson,
} from './lib/probe.js';
import {
  isMobileDevice,
  mobileLoadLimitBytes,
  resolveExportModeForDevice,
  shouldPrefetchEngine,
  shouldUseNativePreview,
  shouldWarmEngineInBackground,
  waveformSampleRate,
} from './lib/device.js';
import { assertOutputBudget, hintOutputBytes, outputMemoryPolicy, mountAudioInput, readAudioOutput } from './lib/memoryPolicy.js';
import {
  completedParts,
  createExportJobStore,
  exportJobFingerprint,
  exportPersistenceMode,
  hasStorageRoomFor,
  sameSource,
} from './lib/exportJobs.js';
import { withActiveTimeout } from './lib/activityWatch.js';
import { createEncodeAhead, exportEngineCount } from './lib/parallelExport.js';
import { hardResetApp } from './lib/cacheReset.js';
import { splitMessage } from './lib/messages.js';
import { computeWaveformPeaks } from './lib/peaks.js';
import { Toaster } from './components/Toaster.jsx';
import {
  FAST_LOAD_STAGES,
  LOAD_STAGES,
  clamp01,
  combineSecondsProgress,
  etaMsFromSpeed,
  formatDurationShort,
  formatSpeedFactor,
  speedFactor,
} from './lib/progress.js';

const ACCEPTED_AUDIO_TYPES = [
  'audio/*',
  '.aac',
  '.aif',
  '.aiff',
  '.alac',
  '.amr',
  '.flac',
  '.m4a',
  '.mp3',
  '.ogg',
  '.opus',
  '.wav',
  '.wma',
].join(',');

const INITIAL_MESSAGE = 'Carica un file audio e preparerò tutte le parti in un unico passaggio.';

function loadSetting(key, fallback) {
  try {
    const raw = window.localStorage?.getItem(key);
    if (raw === null || raw === undefined) {
      return fallback;
    }
    if (typeof fallback === 'boolean') {
      return raw === '1' || raw === 'true';
    }
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function saveSetting(key, value) {
  try {
    const stored = typeof value === 'boolean' ? (value ? '1' : '0') : JSON.stringify(value);
    window.localStorage?.setItem(key, stored);
  } catch {
    // storage pieno o non disponibile: impostazioni solo per la sessione
  }
}

function createPointId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function getAudioMime(file, extension) {
  if (file?.type) {
    // Normalizza "audio/webm;codecs=opus" ecc. prima di persistere riusare il type.
    return String(file.type).split(';')[0].trim() || file.type;
  }

  const mimeByExtension = {
    '.aac': 'audio/aac',
    '.aif': 'audio/aiff',
    '.aiff': 'audio/aiff',
    '.alac': 'audio/mp4',
    '.amr': 'audio/amr',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.wav': 'audio/wav',
    '.wma': 'audio/x-ms-wma',
  };

  return mimeByExtension[String(extension ?? '').toLowerCase()] ?? 'application/octet-stream';
}

function getFormatLabel(file, extension) {
  if (file?.type?.startsWith('audio/')) {
    return file.type.replace('audio/', '').toUpperCase();
  }

  if (extension) {
    return extension.slice(1).toUpperCase();
  }

  return 'audio';
}

// Un worker che muore tra un comando e l'altro non avvisa: le sue promesse
// resterebbero in attesa per sempre (UI ferma). Ogni richiesta al motore fuori
// da exec (che ha già il suo controllo di inattività) ha quindi una scadenza in
// tempo ATTIVO; scaduta, il motore viene chiuso e ricreato al prossimo uso.
const ENGINE_CALL_TIMEOUT_MS = 90000;
const HELPER_STALL_TIMEOUT_MS = 30000;

async function engineCall(ffmpeg, promise, timeoutMs = ENGINE_CALL_TIMEOUT_MS) {
  try {
    return await withActiveTimeout(
      promise,
      timeoutMs,
      'Il motore ha smesso di rispondere (probabilmente memoria piena): riprova, verrà riavviato.',
    );
  } catch (error) {
    if (error?.isTimeout) {
      try { ffmpeg?.terminate(); } catch { /* già chiuso */ }
    }
    throw error;
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Safari (iPad/iPhone) e alcuni download manager Android leggono il Blob DOPO
  // il click: revocarlo subito tronca/annulla i file da centinaia di MB.
  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function assertStorageFor(bytes) {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (estimate?.quota && estimate?.usage !== undefined) {
      const free = estimate.quota - estimate.usage;
      if (bytes > free) {
        throw new Error(
          `Spazio insufficiente nel browser (mancano ~${Math.ceil((bytes - free) / 1024 / 1024)} MB). Elimina vecchi progetti e riprova.`,
        );
      }
    }
  } catch (estimateError) {
    if (estimateError?.message?.includes('Spazio insufficiente')) {
      throw estimateError;
    }
    // estimate opzionale: ignora
  }
}

// Velocità di export (× tempo reale) misurate su questo dispositivo, per
// stimare la durata PRIMA di premere "Taglia e scarica". Finché non ci sono
// misure si usano valori prudenti per classe di dispositivo.
const SPEED_STORAGE_KEY = 'ac-export-speed-v1';
const SPEED_CHOICE_KEY = 'ac-speed-choice';
const DEFAULT_SPEEDS = {
  desktop: { copy: 300, m4a: 60, mp3: 60, ogg: 45, wav: 150, flac: 80 },
  mobile: { copy: 80, m4a: 12, mp3: 12, ogg: 9, wav: 40, flac: 18 },
};

function exportSpeedKey({ fastCopy, formatId }) {
  return fastCopy ? 'copy' : formatId;
}

function readSpeedMemory() {
  const stored = loadSetting(SPEED_STORAGE_KEY, {});
  return stored && typeof stored === 'object' ? stored : {};
}

function expectedSpeed(key) {
  const measured = Number(readSpeedMemory()[key]);
  if (Number.isFinite(measured) && measured > 0) {
    return { speed: measured, measured: true };
  }
  const table = isMobileDevice() ? DEFAULT_SPEEDS.mobile : DEFAULT_SPEEDS.desktop;
  return { speed: table[key] ?? table.m4a, measured: false };
}

function rememberSpeed(key, speed) {
  if (!Number.isFinite(speed) || speed <= 0) {
    return;
  }
  const memory = readSpeedMemory();
  const previous = Number(memory[key]);
  // Media mobile: una misura anomala (tab in background) non sballa la stima.
  memory[key] = Number.isFinite(previous) && previous > 0 ? previous * 0.6 + speed * 0.4 : speed;
  saveSetting(SPEED_STORAGE_KEY, memory);
}

let mountSequence = 0;

/**
 * "Cancello" per annullare subito un'attesa (es. il download del motore)
 * senza interrompere il lavoro condiviso sottostante, che continua in background.
 */
function createAbortGate() {
  let rejectGate = null;
  const promise = new Promise((_, reject) => {
    rejectGate = reject;
  });
  promise.catch(() => {});
  return {
    promise,
    abort: () => {
      const error = new Error('Operazione annullata.');
      error.cancelled = true;
      rejectGate?.(error);
    },
  };
}

export default function App() {
  const inputRef = useRef(null);
  const objectUrlRef = useRef('');
  const dragDepthRef = useRef(0);
  const waveformRef = useRef(null);
  const exportAbortRef = useRef(false);
  const exportGateRef = useRef(null);
  const exportStageRef = useRef('');
  const exportIOAbortRef = useRef(null);
  const previewTimeoutRef = useRef(null);
  const lastResultUrlsRef = useRef([]);
  const analysisIdRef = useRef(0);
  const isBusyRef = useRef(false);
  const isRecorderBusyRef = useRef(false);
  const sourceFileRef = useRef(null);
  const savedAudioRef = useRef({ id: null, blob: null });
  // Input montato nel motore via WORKERFS (zero copie in RAM/wasm):
  // { ffmpeg, blob, dir, path, memfs }.
  const mountRef = useRef({ ffmpeg: null, blob: null, dir: '', path: '', memfs: false });

  const {
    ffmpegRef,
    engineInfo,
    technicalLog,
    setTechnicalLog,
    ensureReady: ensureEngineReady,
    prefetchEngine,
    resetAfterAbort,
    releaseIdleEngine,
    createHelperEngine,
  } = useFfmpegEngine();
  // Motori aggiuntivi dell'export in corso (conversioni in parallelo, Android):
  // chiusi a fine export e su annullo.
  const exportHelpersRef = useRef(new Set());

  const [statusText, setStatusText] = useState(INITIAL_MESSAGE);
  // Testi "tocca"/"clicca" e scorciatoie da tastiera secondo il dispositivo.
  const touchUi = useMemo(() => isMobileDevice(), []);
  // Export riprendibili (solo telefoni/tablet, vedi lib/exportJobs.js).
  const exportJobStoreRef = useRef(null);
  const getExportJobStore = useCallback(() => {
    if (!exportJobStoreRef.current) {
      exportJobStoreRef.current = createExportJobStore();
    }
    return exportJobStoreRef.current;
  }, []);
  // Export interrotto da una chiusura della scheda, in attesa dello stesso file.
  const pendingJobRef = useRef(null);
  const exportButtonRef = useRef(null);
  const [exportButtonInView, setExportButtonInView] = useState(false);
  const summaryStackRef = useRef(null);
  const [summaryInView, setSummaryInView] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [errorText, setErrorText] = useState('');
  // Avvisi fissi in alto (conferme ed errori sempre visibili, anche su telefono).
  const [toasts, setToasts] = useState([]);
  const toastSeqRef = useRef(0);
  const toastTimersRef = useRef(new Map());
  const dismissToast = useCallback((id) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((previous) => previous.filter((toast) => toast.id !== id));
  }, []);
  const notify = useCallback(({ kind = 'info', title, detail = '', action = null, duration } = {}) => {
    if (!title) {
      return 0;
    }
    toastSeqRef.current += 1;
    const id = toastSeqRef.current;
    setToasts((previous) => {
      // Un solo errore alla volta (il più recente) e al massimo tre avvisi.
      const rest = kind === 'error' ? previous.filter((toast) => toast.kind !== 'error') : previous;
      return [...rest, { id, kind, title, detail, action }].slice(-3);
    });
    const ms = duration ?? (kind === 'error' ? 0 : action ? 6000 : 3500);
    if (ms > 0) {
      toastTimersRef.current.set(id, window.setTimeout(() => dismissToast(id), ms));
    }
    return id;
  }, [dismissToast]);
  // Ogni errore compare anche come avviso fisso: su telefono il testo in pagina
  // può essere fuori schermo. Quando l'errore si azzera, sparisce anche l'avviso.
  useEffect(() => {
    if (!errorText) {
      setToasts((previous) => previous.filter((toast) => toast.kind !== 'error'));
      return;
    }
    const { title, detail } = splitMessage(errorText);
    notify({ kind: 'error', title, detail });
  }, [errorText, notify]);

  useEffect(() => () => {
    for (const timer of toastTimersRef.current.values()) window.clearTimeout(timer);
  }, []);
  const [mode, setMode] = useState('equal');
  const [equalParts, setEqualParts] = useState(2);
  const [customCuts, setCustomCuts] = useState([]);
  const [cutsHistory, setCutsHistory] = useState([]);
  const [currentTime, setCurrentTime] = useState(0);
  const [lastResult, setLastResult] = useState(null);
  const [audioFile, setAudioFile] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  // 0 = forma d'onda adattata alla larghezza: panoramica immediata anche
  // su lezioni lunghe e rendering leggero; lo zoom resta a portata di slider.
  const [zoom, setZoom] = useState(0);
  const [loopRegion, setLoopRegion] = useState(null);
  const [loopDraft, setLoopDraft] = useState(null);
  const [bookmarks, setBookmarks] = useState([]);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [silenceThresholdDb, setSilenceThresholdDb] = useState(-30);
  const [silenceMinDuration, setSilenceMinDuration] = useState(2);
  const [silenceMinSegment, setSilenceMinSegment] = useState(8);
  const [cleanupPreset, setCleanupPreset] = useState(() => {
    const saved = loadSetting('ac-cleanup-preset', 'lecture');
    return CLEANUP_PRESETS[saved] && saved !== 'none' ? saved : 'lecture';
  });
  const [shortenPauses, setShortenPauses] = useState(() => loadSetting('ac-shorten-pauses', false));
  // { presetId, label, start, duration, originalUrl, cleanedUrl } dell'ultima anteprima A/B.
  const [cleanupPreview, setCleanupPreview] = useState(null);
  // { presetId, label, shortenPauses } della pulizia applicata al file corrente.
  const [appliedCleanup, setAppliedCleanup] = useState(null);
  const [originalAudioBackup, setOriginalAudioBackup] = useState(null);
  const [lastDetectionSummary, setLastDetectionSummary] = useState('');
  const [activeCapture, setActiveCapture] = useState('none');
  const [projects, setProjects] = useState([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState('');
  const [currentProjectId, setCurrentProjectId] = useState(null);
  const [saveStatus, setSaveStatus] = useState('');
  const [isRecorderBusy, setIsRecorderBusy] = useState(false);
  const [exportFormat, setExportFormat] = useState(() => loadSetting('ac-export-format', 'm4a'));
  const [exportBitrate, setExportBitrate] = useState(() => Number(loadSetting('ac-export-bitrate', 128)) || 128);
  // true = taglio senza ricodifica (se la sorgente lo permette). Impostato a
  // ogni caricamento dalla scelta ricordata dell'utente (default: veloce).
  const [fastCopy, setFastCopy] = useState(false);
  const [fadeSeconds, setFadeSeconds] = useState(() => Number(loadSetting('ac-fade', 0)) || 0);
  const [exportDest, setExportDest] = useState(() => loadSetting('ac-export-dest', 'auto'));
  const [skipExisting, setSkipExisting] = useState(true);
  const [advisorNote, setAdvisorNote] = useState('');
  const [resumeNotice, setResumeNotice] = useState('');
  const [baseNameOverride, setBaseNameOverride] = useState('');
  const [segmentNames, setSegmentNames] = useState({});
  const [isExporting, setIsExporting] = useState(false);
  const [exportDetail, setExportDetail] = useState(null);
  const [previewIndex, setPreviewIndex] = useState(null);
  const [failedExportIndex, setFailedExportIndex] = useState(null);
  const [chaptersStatus, setChaptersStatus] = useState('');
  const [timestampDraft, setTimestampDraft] = useState('');
  const [projectJsonStatus, setProjectJsonStatus] = useState('');
  const [loadJob, setLoadJob] = useState(null);
  const [waveformError, setWaveformError] = useState('');
  const [swWaiting, setSwWaiting] = useState(false);
  // Operazione lunga non-export (silenzi, pulizia, AI, selezione A-B):
  // { kind, title, detail, frac, etaMs, speed, stage, startedAt }.
  const [task, setTask] = useState(null);
  const loadAbortRef = useRef(null);
  const audioFileRef = useRef(null);
  const loadJobRef = useRef(null);
  const timeUpdateRef = useRef({ lastAt: 0, value: 0 });
  const waveformDecodePendingRef = useRef(false);
  const waveformDecodeCountRef = useRef(0);
  const [waveformDecodePending, setWaveformDecodePending] = useState(false);
  const [previewFallbackSource, setPreviewFallbackSource] = useState('');
  const handleWaveformDecodePending = useCallback((pending) => {
    waveformDecodeCountRef.current = Math.max(0, waveformDecodeCountRef.current + (pending ? 1 : -1));
    waveformDecodePendingRef.current = waveformDecodeCountRef.current > 0;
    setWaveformDecodePending(waveformDecodePendingRef.current);
  }, []);

  const plan = useMemo(() => buildPlan({
    duration: audioFile?.duration ?? 0,
    mode,
    equalParts,
    customCuts,
  }), [audioFile?.duration, mode, equalParts, customCuts]);

  const backupUrlRef = useRef(null);
  backupUrlRef.current = originalAudioBackup?.objectUrl ?? null;

  useEffect(() => {
    audioFileRef.current = audioFile;
  }, [audioFile]);
  useEffect(() => {
    loadJobRef.current = loadJob;
  }, [loadJob]);
  useEffect(() => {
    const handleSwWaiting = () => setSwWaiting(true);
    window.addEventListener('app-sw-waiting', handleSwWaiting);
    return () => window.removeEventListener('app-sw-waiting', handleSwWaiting);
  }, []);

  const effectiveBaseName = baseNameOverride.trim() || audioFile?.baseName || 'audio';
  // Formato in cui la sorgente si taglia senza ricodifica (null = serve convertire).
  const naturalFormatId = naturalCopyFormat(audioFile?.extension, audioFile?.detectedContainer ?? null);
  const effectiveFastCopy = Boolean(fastCopy && naturalFormatId);
  const effectiveFormatId = effectiveFastCopy ? naturalFormatId : getExportFormat(exportFormat).id;

  // Frequenza di decodifica della sola forma d'onda (3 kHz sui dispositivi deboli).
  const waveformRate = useMemo(() => waveformSampleRate(), []);

  // Su mobile con file molto pesanti la decodifica integrale per la waveform
  // (GB di PCM) uccide la tab: si usa l'anteprima nativa leggera.
  const useNativePreview = useMemo(
    () => shouldUseNativePreview({
      sizeBytes: audioFile?.size ?? 0,
      durationSeconds: audioFile?.duration ?? 0,
      sampleRate: waveformRate,
    }),
    [audioFile?.size, audioFile?.duration, waveformRate],
  );

  // Forma d'onda anche per i file lunghi: picchi calcolati a blocchi da ~60 s
  // (memoria costante). Intanto l'anteprima nativa permette già ascolto e tagli.
  const [peaksState, setPeaksState] = useState(null);
  const [peaksShownFor, setPeaksShownFor] = useState('');
  const peaksStartAtRef = useRef(0);
  useEffect(() => {
    const file = audioFileRef.current;
    if (!file?.objectUrl || !useNativePreview || file.browserPlayable === false) {
      setPeaksState(null);
      return undefined;
    }
    const source = file.objectUrl;
    const controller = new AbortController();
    let lastFrac = 0;
    setPeaksState({ source, status: 'working', frac: 0, peaks: null });
    computeWaveformPeaks(file.blob, {
      durationSeconds: file.duration,
      signal: controller.signal,
      // Mai insieme a export/pulizia: i picchi di memoria non si sommano.
      isPaused: () => isBusyRef.current,
      onProgress: (frac) => {
        if (frac < 1 && frac - lastFrac < 0.03) return;
        lastFrac = frac;
        setPeaksState((previous) => (previous?.source === source && previous.status === 'working'
          ? { ...previous, frac }
          : previous));
      },
    })
      .then((result) => {
        setPeaksState((previous) => (previous?.source !== source ? previous
          : result ? { source, status: 'ready', frac: 1, peaks: result.peaks }
            : { source, status: 'unsupported', frac: 0, peaks: null }));
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPeaksState((previous) => (previous?.source === source
          ? { source, status: 'unsupported', frac: 0, peaks: null }
          : previous));
      });
    return () => controller.abort();
  }, [audioFile?.objectUrl, audioFile?.browserPlayable, useNativePreview]);

  // Passaggio automatico alla forma d'onda appena pronta, mai a metà ascolto:
  // si aspetta la pausa e si riparte dallo stesso punto.
  const peaksReady = Boolean(audioFile) && peaksState?.status === 'ready' && peaksState.source === audioFile.objectUrl;
  useEffect(() => {
    if (!peaksReady || isPlaying || peaksShownFor === peaksState.source) return;
    peaksStartAtRef.current = waveformRef.current?.getCurrentTime?.() ?? 0;
    setPeaksShownFor(peaksState.source);
  }, [peaksReady, isPlaying, peaksShownFor, peaksState]);
  const showPeaksWaveform = peaksReady && peaksShownFor === audioFile?.objectUrl;
  const nativeNote = peaksState && audioFile && peaksState.source === audioFile.objectUrl
    ? peaksState.status === 'working'
      ? `Preparo la forma d’onda… ${Math.round((peaksState.frac || 0) * 100)}%. Intanto puoi già ascoltare, tagliare e scaricare.`
      : peaksState.status === 'ready'
        ? 'Forma d’onda pronta: compare appena metti in pausa.'
        : 'Forma d’onda non disponibile per questo formato su questo dispositivo: ascolto, tagli ed export funzionano normalmente.'
    : null;

  /**
   * Rende disponibile l'audio corrente al motore SENZA copiarlo: WORKERFS
   * legge il File/Blob a pezzi dal worker (niente lettura integrale in RAM,
   * niente copia nella memoria wasm che non si restringe mai).
   * Fallback MEMFS solo se il mount non è disponibile.
   */
  async function ensureInputMounted(ffmpeg, source = audioFileRef.current) {
    const blob = source?.blob;
    if (!blob) {
      throw new Error('Audio non più disponibile in memoria: ricarica il file.');
    }
    const current = mountRef.current;
    if (current.ffmpeg === ffmpeg && current.blob === blob && current.path) {
      return current.path;
    }
    if (current.ffmpeg === ffmpeg) {
      await releaseMount(ffmpeg);
    }
    mountSequence += 1;
    const mounted = await mountAudioInput(ffmpeg, source, mountSequence);
    mountRef.current = mounted;
    return mounted.path;
  }

  async function releaseMount(ffmpeg = ffmpegRef.current) {
    const current = mountRef.current;
    mountRef.current = { ffmpeg: null, blob: null, dir: '', path: '', memfs: false };
    if (!ffmpeg || current.ffmpeg !== ffmpeg || !current.path) {
      return;
    }
    try {
      if (current.memfs) {
        await safeDelete(ffmpeg, current.path);
      } else if (current.dir) {
        await ffmpeg.unmount(current.dir);
        await ffmpeg.deleteDir(current.dir);
      }
    } catch {
      // best-effort: il motore resta usabile anche con un mount orfano
    }
  }

  function handleCancelAnalysis() {
    if (waveformDecodePendingRef.current && audioFileRef.current) {
      setPreviewFallbackSource(audioFileRef.current.objectUrl);
    }
    analysisIdRef.current += 1;
    if (loadJobRef.current?.stage === 'analysis') {
      resetAfterAbort();
      mountRef.current = { ffmpeg: null, blob: null, dir: '', path: '', memfs: false };
    }
    try {
      loadAbortRef.current?.abort();
    } catch {
      // ignore
    }
    loadAbortRef.current = null;
    isBusyRef.current = false;
    setIsBusy(false);
    setLoadJob(null);
    setStatusText(audioFileRef.current
      ? 'Forma d’onda interrotta: ascolto, tagli ed export restano attivi.'
      : 'Caricamento annullato. Scegli di nuovo il file quando vuoi.');
  }

  const waveformCuts = useMemo(() => {
    if (mode === 'custom') {
      return customCuts;
    }
    return (plan.cutPoints ?? []).map((position, index) => ({
      id: `equal-${index}`,
      value: formatClock(position),
      position,
    }));
  }, [mode, customCuts, plan.cutPoints]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = '';
      }

      if (backupUrlRef.current && backupUrlRef.current !== objectUrlRef.current) {
        URL.revokeObjectURL(backupUrlRef.current);
        backupUrlRef.current = null;
      }

      for (const url of lastResultUrlsRef.current) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      lastResultUrlsRef.current = [];

      if (previewTimeoutRef.current) {
        window.clearTimeout(previewTimeoutRef.current);
      }

      loadAbortRef.current?.abort();
      exportIOAbortRef.current?.abort();
      analysisIdRef.current += 1;
      const preview = cleanupPreviewRef.current;
      if (preview) { URL.revokeObjectURL(preview.originalUrl); URL.revokeObjectURL(preview.cleanedUrl); }
      sourceFileRef.current = null;
      savedAudioRef.current = { id: null, blob: null };
      audioFileRef.current = null;
      mountRef.current = { ffmpeg: null, blob: null, dir: '', path: '', memfs: false };
    };
  }, []);

  /**
   * Stesso file di un export interrotto (scheda chiusa dal sistema): tornano
   * tagli e impostazioni audio di allora, così l'impronta del lavoro coincide
   * e «Taglia e scarica» riusa le parti già pronte. Ritorna il job o null.
   */
  function restoreInterruptedJob(nextAudio) {
    const job = pendingJobRef.current;
    if (!job || !sameSource(job.source, nextAudio)) {
      return null;
    }
    const ui = job.ui ?? {};
    if (ui.mode === 'custom' && Array.isArray(ui.customCuts) && ui.customCuts.length > 0) {
      setMode('custom');
      setCustomCuts(ui.customCuts.map((cut) => ({
        id: createPointId(),
        value: String(cut?.value ?? ''),
        position: typeof cut?.position === 'number' && Number.isFinite(cut.position) ? cut.position : null,
      })));
    } else if (Number.isInteger(ui.equalParts) && ui.equalParts >= 2) {
      setMode('equal');
      setEqualParts(ui.equalParts);
    } else {
      return null;
    }
    if (typeof ui.exportFormat === 'string') setExportFormat(getExportFormat(ui.exportFormat).id);
    if (typeof ui.exportBitrate === 'number' && ui.exportBitrate > 0) setExportBitrate(ui.exportBitrate);
    setFastCopy(Boolean(ui.fastCopy) && Boolean(naturalCopyFormat(nextAudio.extension)));
    if (typeof ui.fadeSeconds === 'number' && ui.fadeSeconds >= 0) setFadeSeconds(Math.min(2, ui.fadeSeconds));
    if (ui.segmentNames && typeof ui.segmentNames === 'object') setSegmentNames(ui.segmentNames);
    if (typeof ui.baseNameOverride === 'string') setBaseNameOverride(ui.baseNameOverride);
    return job;
  }

  async function analyzeFile(file) {
    if (!file) {
      return false;
    }
    if (isBusyRef.current || waveformDecodePendingRef.current) {
      setErrorText('Attendi il completamento dell’operazione in corso prima di caricare un altro file.');
      return false;
    }
    if (isRecorderBusyRef.current) {
      setErrorText('Ferma la registrazione prima di caricare un altro file.');
      return false;
    }
    if (file.size === 0) {
      setErrorText('Il file è vuoto (0 byte). Scegli un file audio valido.');
      return false;
    }
    // Guardia anti-crash mobile PRIMA di decodificare: su iPad/Android
    // la decodifica di file enormi uccide la tab.
    const loadLimit = mobileLoadLimitBytes();
    if (Number.isFinite(loadLimit) && file.size > loadLimit) {
      const limitMb = Math.round(loadLimit / 1024 / 1024);
      const sizeMb = Math.max(1, Math.round(file.size / 1024 / 1024));
      setErrorText(
        `File troppo grande per questo dispositivo (~${sizeMb} MB, limite ~${limitMb} MB): ` +
        'su telefono/tablet il browser esaurisce la memoria. Usa un file più corto, ' +
        'comprimilo in MP3/M4A, oppure apri il sito da un computer.',
      );
      setStatusText('File rifiutato per proteggere la memoria del dispositivo.');
      return false;
    }

    const analysisId = analysisIdRef.current + 1;
    analysisIdRef.current = analysisId;
    const isStale = () => analysisIdRef.current !== analysisId;
    const abortController = new AbortController();
    loadAbortRef.current = abortController;

    const extension = getExtension(file.name);
    const outputExtension = extension || '.audio';
    const baseName = stripExtension(file.name);
    const mimeType = getAudioMime(file, outputExtension);
    const startedAt = Date.now();
    let objectUrl = '';
    let keepObjectUrl = false;

    setErrorText('');
    setLastResult(null);
    setWaveformError('');
    isBusyRef.current = true;
    setIsBusy(true);
    setStatusText(`Leggo "${file.name}"…`);
    setLoadJob({
      active: true,
      stage: 'metadata',
      stages: FAST_LOAD_STAGES,
      frac: null,
      fileName: file.name,
      startedAt,
    });

    try {
      let duration = NaN;
      let technicalMessage = 'File pronto.';
      const formatLabel = getFormatLabel(file, outputExtension);

      objectUrl = URL.createObjectURL(file);

      // Percorso veloce: se il browser legge il file, è pronto SUBITO
      // (ascolto, forma d'onda, tagli). Il motore serve solo per esportare
      // e intanto si scarica in background.
      let browserDurationOk = false;
      try {
        duration = await readAudioDurationFromBrowser(objectUrl, mimeType, { signal: abortController.signal });
        browserDurationOk = Number.isFinite(duration) && duration > 0;
        technicalMessage = 'Durata letta direttamente dal browser (nessun download necessario).';
      } catch {
        technicalMessage = 'Il browser non legge questo formato: uso il motore locale.';
      }
      if (isStale()) {
        return false;
      }

      if (!browserDurationOk) {
        // Percorso motore: formato che il browser non sa leggere (wma, amr, …).
        setLoadJob((previous) => previous?.active
          ? { ...previous, stage: 'engine', stages: LOAD_STAGES, frac: null }
          : previous);
        setStatusText(
          file.size > HEAVY_INPUT_BYTES
            ? 'Formato non letto dal browser e file molto grande: preparo il motore locale, può volerci un po’…'
            : 'Formato non letto dal browser: preparo il motore locale per analizzarlo…',
        );
        const ffmpeg = await ensureEngineReady();
        if (isStale()) {
          return false;
        }
        setLoadJob((previous) => previous?.active ? { ...previous, stage: 'analysis', frac: null } : previous);
        setStatusText('Analizzo il file con il motore locale…');
        const source = { blob: file, extension: outputExtension, name: file.name };
        const inputPath = await ensureInputMounted(ffmpeg, source);
        const inspection = await inspectWithEngine(ffmpeg, inputPath, analysisId);
        if (isStale()) {
          return false;
        }
        duration = inspection.durationSeconds;
        technicalMessage = `Durata letta con il motore locale${inspection.note}`;
      }

      if (!Number.isFinite(duration) || duration <= 0) {
        throw new Error('Durata non valida. Prova con un file audio differente.');
      }

      const detectedContainer = await detectAudioContainer(file);
      if (isStale()) return false;
      if (mountRef.current.blob && mountRef.current.blob !== file) {
        await releaseMount();
      }
      if (isStale()) return false;
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      objectUrlRef.current = objectUrl;
      keepObjectUrl = true;

      const nextAudio = {
        baseName,
        duration,
        extension: outputExtension,
        detectedContainer,
        formatLabel,
        mimeType,
        name: file.name,
        objectUrl,
        size: file.size,
        // Il File è già un Blob: montato nel motore e riusato dal salvataggio
        // progetto senza nessuna copia in RAM.
        blob: file,
        lastModified: file?.lastModified ?? null,
        // false = il browser non sa riprodurlo (wma, aiff, amr…): serve un'anteprima.
        browserPlayable: browserDurationOk,
      };
      audioFileRef.current = nextAudio;
      setAudioFile(nextAudio);
      savedAudioRef.current = { id: null, blob: null };
      setPreviewFallbackSource('');
      sourceFileRef.current = file instanceof File ? file : null;
      setMode('equal');
      setEqualParts(2);
      setCustomCuts([]);
      setCutsHistory([]);
      setCurrentTime(0);
      setIsPlaying(false);
      setPlaybackRate(1);
      setZoom(0);
      setLoopRegion(null);
      setLoopDraft(null);
      setBookmarks([]);
      setAppliedCleanup(null);
      setCleanupPreview(null);
      setLastDetectionSummary('');
      setBaseNameOverride('');
      setSegmentNames({});
      setPreviewIndex(null);
      // Default più veloce possibile: se la sorgente è già MP3/M4A si taglia
      // senza ricodifica (qualità identica, secondi invece di minuti), a meno
      // che l'utente non abbia scelto esplicitamente «Converti».
      setFastCopy(loadSetting(SPEED_CHOICE_KEY, 'fast') !== 'convert' && Boolean(naturalCopyFormat(outputExtension, detectedContainer)));
      setFadeSeconds(0);
      setIsExporting(false);
      for (const url of lastResultUrlsRef.current) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      lastResultUrlsRef.current = [];

      setOriginalAudioBackup((previousBackup) => {
        if (previousBackup?.objectUrl && previousBackup.objectUrl !== objectUrl) {
          URL.revokeObjectURL(previousBackup.objectUrl);
        }
        return null;
      });

      const resumedJob = touchUi ? restoreInterruptedJob(nextAudio) : null;
      if (resumedJob) {
        const done = completedParts(resumedJob).length;
        const total = Number(resumedJob.total) || done;
        setResumeNotice(
          `Tagli e impostazioni dell’export interrotto ripristinati: ${done} di ${total} parti sono già pronte. Premi «Taglia e scarica» per completare.`,
        );
        notify({
          kind: 'success',
          title: 'Export ripristinato',
          detail: `${done} di ${total} parti già pronte: «Taglia e scarica» crea solo quelle mancanti.`,
          duration: 7000,
        });
      }

      setStatusText(
        browserDurationOk
          ? `File pronto (${formatClock(duration)}). Ascolta, segna i tagli e premi «Taglia e scarica».`
          : `File pronto (${formatClock(duration)}). Il browser non riproduce questo formato: puoi già tagliare per tempi o parti uguali, oppure creare un’anteprima ascoltabile.`,
      );
      setTechnicalLog(technicalMessage);
      // La waveform (o l'anteprima nativa) completa la barra di caricamento.
      setLoadJob(browserDurationOk
        ? (previous) => ({
          active: true,
          stage: 'waveform',
          stages: previous?.stages ?? FAST_LOAD_STAGES,
          frac: 0,
          fileName: file.name,
          startedAt,
        })
        : null);
      loadAbortRef.current = null;
      clearPreview();
      return true;
    } catch (error) {
      console.error(error);
      if (isStale()) {
        return false;
      }
      if (ffmpegRef.current?.loaded === false) {
        resetAfterAbort();
        mountRef.current = { ffmpeg: null, blob: null, dir: '', path: '', memfs: false };
      }
      setErrorText(error.message || 'Non sono riuscito ad analizzare il file.');
      setStatusText('Qualcosa è andato storto durante l’analisi del file.');
      setLoadJob(null);
      return false;
    } finally {
      if (objectUrl && !keepObjectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
      if (loadAbortRef.current === abortController) {
        loadAbortRef.current = null;
      }
      if (analysisIdRef.current === analysisId) {
        isBusyRef.current = false;
        setIsBusy(false);
      }
    }
  }

  /**
   * Durata + verifica traccia audio col motore (solo formati che il browser
   * non legge). ffprobe di ffmpeg.wasm 0.12 esce SEMPRE con -1 anche quando
   * riesce: si giudica dal contenuto del JSON, mai dal codice di uscita.
   * Se il JSON manca, fallback sul log di `ffmpeg -i` (Duration + Stream).
   */
  async function inspectWithEngine(ffmpeg, inputPath, analysisId) {
    const probeOutputName = `probe-${Date.now()}-${analysisId}.json`;
    let probe = parseProbeJson('');
    try {
      await runFfprobe(ffmpeg, [
        '-v', 'error',
        '-show_entries', 'format=duration:stream=codec_type',
        '-of', 'json',
        inputPath,
        '-o', probeOutputName,
      ]);
      probe = parseProbeJson(await ffmpeg.readFile(probeOutputName, 'utf8'));
    } catch (error) {
      if (ffmpeg.loaded === false) throw error;
      // probe inconclusiva: decide il log di ffmpeg -i
    } finally {
      await safeDelete(ffmpeg, probeOutputName);
    }

    let durationSeconds = probe.durationSeconds;
    let logHasAudio = false;
    let logHasVideo = false;
    if (!probe.ok || !probe.hasAudio || !Number.isFinite(durationSeconds)) {
      try {
        // `ffmpeg -i` senza output stampa sempre durata e stream (ed esce != 0).
        const { logText } = await runFfmpeg(ffmpeg, ['-hide_banner', '-i', inputPath], { captureLog: true });
        const parsed = parseFfmpegInputLog(logText);
        logHasAudio = parsed.hasAudio;
        logHasVideo = parsed.hasVideo;
        if (!Number.isFinite(durationSeconds) && parsed.durationSeconds > 0) {
          durationSeconds = parsed.durationSeconds;
        }
      } catch {
        // log non disponibile
      }
    }

    const decision = decideAudioAcceptance({
      ffprobeOk: probe.ok,
      ffprobeHasAudio: probe.hasAudio,
      ffmpegLogHasAudio: logHasAudio,
      ffmpegLogHasVideo: logHasVideo,
      browserDurationOk: false,
    });
    if (!decision.accept) {
      throw new Error(decision.error);
    }
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      throw new Error('Impossibile leggere la durata di questo file. Prova a convertirlo in MP3 o M4A.');
    }
    return {
      durationSeconds,
      note: decision.reason === 'ffmpeg-log-audio' ? ' (traccia audio confermata via log ffmpeg).' : '.',
    };
  }

  function clearPreview() {
    if (previewTimeoutRef.current) {
      window.clearTimeout(previewTimeoutRef.current);
      previewTimeoutRef.current = null;
    }
    setPreviewIndex(null);
  }

  const handleRecordingChange = useCallback((recording) => {
    isRecorderBusyRef.current = recording;
    setIsRecorderBusy(recording);
  }, []);

  async function handleInputChange(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file && !isBusyRef.current) {
      setCurrentProjectId(null);
      await analyzeFile(file);
    }
  }

  function handleDragEnter(event) {
    event.preventDefault();
    dragDepthRef.current += 1;
    if (!isBusy) {
      setDragActive(true);
    }
  }

  function handleDragLeave(event) {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragActive(false);
    }
  }

  function handleDragOver(event) {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = isBusy ? 'none' : 'copy';
    }
  }

  useEffect(() => {
    isBusyRef.current = isBusy;
  }, [isBusy]);

  async function handleDrop(event) {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);

    if (isBusyRef.current || isRecorderBusyRef.current) {
      return;
    }

    const file = event.dataTransfer.files?.[0];
    if (file) {
      setCurrentProjectId(null);
      await analyzeFile(file);
    }
  }

  const pushCutsHistory = useCallback((cuts) => {
    setCutsHistory((previous) => [...previous.slice(-19), cuts]);
  }, []);

  const addCutAt = useCallback(
    (seconds) => {
      if (!audioFile?.duration) {
        return;
      }

      const safeSeconds = clamp(seconds, 0.25, Math.max(0.25, audioFile.duration - 0.25));
      const wasEqual = mode === 'equal';
      // In "Parti uguali" i tagli visibili vengono dal piano, non da
      // customCuts (vuoto): vanno conservati, altrimenti aggiungere un
      // taglio farebbe collassare il piano a 2 parti (su tablet è il gesto
      // principale: preset «3 parti» + «Taglia qui» per la quarta).
      const baseCuts = wasEqual ? cutsFromEqualPlan(plan.cutPoints, createPointId) : customCuts;
      const alreadyNear = baseCuts.some(
        (point) =>
          typeof point.position === 'number' &&
          Math.abs(point.position - safeSeconds) < 0.1,
      );
      if (alreadyNear) {
        notify({ kind: 'info', title: `C’è già un taglio a ${formatClock(safeSeconds)}` });
        return;
      }
      pushCutsHistory(customCuts);
      setMode('custom');
      const nextCuts = [
        ...baseCuts,
        {
          id: createPointId(),
          value: formatClock(safeSeconds),
          position: safeSeconds,
        },
      ].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
      setCustomCuts(nextCuts);
      const parts = nextCuts.filter((point) => typeof point.position === 'number').length + 1;
      notify({
        kind: 'success',
        title: `Taglio aggiunto a ${formatClock(safeSeconds)}`,
        detail: `Ora ${parts} parti.${wasEqual ? ' Sei passato a «Punti personalizzati».' : ''}`,
        action: {
          label: 'Annulla',
          onClick: () => {
            undoCutsRef.current?.();
            if (wasEqual) setMode('equal');
          },
        },
      });
    },
    [audioFile?.duration, customCuts, pushCutsHistory, mode, notify, plan.cutPoints],
  );

  const handleUndoCuts = useCallback(() => {
    if (cutsHistory.length === 0) {
      return;
    }
    const restored = cutsHistory[cutsHistory.length - 1];
    setCutsHistory(cutsHistory.slice(0, -1));
    setCustomCuts(restored);
  }, [cutsHistory]);
  // Il pulsante "Annulla" di un avviso deve usare la cronologia attuale, non quella del momento del taglio.
  const undoCutsRef = useRef(null);
  undoCutsRef.current = handleUndoCuts;

  const handleSortAndCleanCuts = useCallback(() => {
    if (customCuts.length < 2) {
      return;
    }
    pushCutsHistory(customCuts);
    const sorted = [...customCuts].sort((a, b) => {
      const left = typeof a.position === 'number' ? a.position : parseTimeInput(a.value) ?? Infinity;
      const right = typeof b.position === 'number' ? b.position : parseTimeInput(b.value) ?? Infinity;
      return left - right;
    });
    const deduped = [];
    for (const point of sorted) {
      const pos = typeof point.position === 'number' ? point.position : parseTimeInput(point.value);
      const last = deduped[deduped.length - 1];
      const lastPos = last ? (typeof last.position === 'number' ? last.position : parseTimeInput(last.value)) : null;
      if (lastPos !== null && pos !== null && Math.abs(pos - lastPos) < 0.1) {
        continue;
      }
      deduped.push(point);
    }
    setCustomCuts(deduped);
  }, [customCuts, pushCutsHistory]);

  const handleWaveformCutMove = useCallback((id, position) => {
    if (!Number.isFinite(position)) {
      return;
    }
    const duration = audioFile?.duration ?? 0;
    const safePosition = duration > 0.5
      ? clamp(position, 0.25, duration - 0.25)
      : clamp(position, 0, Math.max(0, duration));
    if (String(id).startsWith('equal-')) {
      // Trascinare un taglio in modalità "parti uguali" converte in custom.
      const index = Number(String(id).split('-')[1]);
      const points = (plan.cutPoints ?? []).map((pos, i) => ({
        id: i === index ? createPointId() : createPointId(),
        value: formatClock(i === index ? safePosition : pos),
        position: i === index ? safePosition : pos,
      }));
      pushCutsHistory(customCuts);
      setMode('custom');
      setCustomCuts(points);
      return;
    }
    setCustomCuts((previous) =>
      previous.map((point) =>
        point.id === id
          ? { ...point, value: formatClock(safePosition), position: safePosition }
          : point,
      ),
    );
  }, [plan.cutPoints, customCuts, audioFile?.duration, pushCutsHistory]);

  const handleWaveformAddCut = useCallback((seconds) => {
    addCutAt(seconds);
  }, [addCutAt]);

  function updateCutPoint(id, value) {
    const parsed = parseTimeInput(value);
    setCustomCuts((previous) =>
      previous.map((point) => {
        if (point.id !== id) {
          return point;
        }
        return {
          ...point,
          value,
          position:
            parsed !== null && Number.isFinite(parsed) ? parsed : null,
        };
      }),
    );
  }

  const updateCutPointPosition = useCallback((id, position) => {
    if (!Number.isFinite(position)) {
      return;
    }
    if (String(id).startsWith('equal-')) {
      handleWaveformCutMove(id, position);
      return;
    }
    setCustomCuts((previous) =>
      previous.map((point) =>
        point.id === id
          ? { ...point, value: formatClock(position), position }
          : point,
      ),
    );
  }, [handleWaveformCutMove]);

  function removeCutPoint(id) {
    pushCutsHistory(customCuts);
    setCustomCuts(customCuts.filter((point) => point.id !== id));
  }

  const handleTogglePlay = useCallback(() => {
    waveformRef.current?.togglePlay();
  }, []);

  const handleSkip = useCallback((delta) => {
    waveformRef.current?.skip(delta);
  }, []);

  const RATE_STEPS = RATE_PRESETS;

  const handleRateChange = useCallback((rate) => {
    if (typeof rate === 'number' && rate > 0) {
      setPlaybackRate(rate);
    }
  }, []);

  const handleSlowDown = useCallback(() => {
    setPlaybackRate((current) => {
      const index = RATE_STEPS.findIndex((rate) => Math.abs(rate - current) < 0.01);
      if (index > 0) {
        return RATE_STEPS[index - 1];
      }
      return RATE_STEPS[0];
    });
  }, [RATE_STEPS]);

  const handleSpeedUp = useCallback(() => {
    setPlaybackRate((current) => {
      const index = RATE_STEPS.findIndex((rate) => Math.abs(rate - current) < 0.01);
      if (index === -1) {
        return 1;
      }
      if (index < RATE_STEPS.length - 1) {
        return RATE_STEPS[index + 1];
      }
      return RATE_STEPS[RATE_STEPS.length - 1];
    });
  }, [RATE_STEPS]);

  const handleZoomChange = useCallback((value) => {
    setZoom(value);
  }, []);

  const getLivePosition = useCallback(() => {
    return waveformRef.current?.getCurrentTime?.() ?? currentTime;
  }, [currentTime]);

  const handleSetLoopStart = useCallback(() => {
    const position = getLivePosition();
    setLoopRegion(null);
    setLoopDraft(position);
  }, [getLivePosition]);

  const handleSetLoopEnd = useCallback(() => {
    const position = getLivePosition();
    if (loopDraft !== null && position > loopDraft + 0.2) {
      setLoopRegion({ start: loopDraft, end: position });
      setLoopDraft(null);
      return;
    }
    if (loopRegion && position > loopRegion.start + 0.2) {
      setLoopRegion({ start: loopRegion.start, end: position });
    }
  }, [getLivePosition, loopDraft, loopRegion]);

  const handleClearLoop = useCallback(() => {
    setLoopRegion(null);
    setLoopDraft(null);
  }, []);

  const handleAddCutHere = useCallback(() => {
    const position = getLivePosition();
    addCutAt(position);
  }, [addCutAt, getLivePosition]);

  const handleAddBookmarkHere = useCallback(() => {
    if (!audioFile?.duration) {
      return;
    }
    const position = clamp(getLivePosition(), 0, audioFile.duration);
    setBookmarks((previous) =>
      [
        ...previous,
        { id: createPointId(), position, note: '' },
      ].sort((left, right) => left.position - right.position),
    );
    notify({
      kind: 'success',
      title: `Segnalibro a ${formatClock(position)}`,
      detail: 'Puoi aggiungere una nota nella lista «Segnalibri».',
    });
  }, [audioFile?.duration, getLivePosition, notify]);

  const handleBookmarkJump = useCallback(
    (id) => {
      const bookmark = bookmarks.find((item) => item.id === id);
      if (bookmark) {
        waveformRef.current?.seekTo(bookmark.position);
      }
    },
    [bookmarks],
  );

  const handleBookmarkNoteChange = useCallback((id, note) => {
    setBookmarks((previous) =>
      previous.map((bookmark) =>
        bookmark.id === id ? { ...bookmark, note } : bookmark,
      ),
    );
  }, []);

  const handleBookmarkRemove = useCallback((id) => {
    setBookmarks((previous) => previous.filter((bookmark) => bookmark.id !== id));
  }, []);

  const handleWaveformReady = useCallback((duration) => {
    const current = audioFileRef.current;
    const job = loadJobRef.current;
    // Decode di un file precedente risolta dopo il cambio: non toccare il job nuovo.
    if (job?.active && current && job.fileName && job.fileName !== current.name) {
      return;
    }
    setLoadJob((previous) => (previous?.stage === 'waveform' ? null : previous));
    if (current && Number.isFinite(duration) && duration > 0) {
      // Seconda guardia: una durata molto diversa da quella caricata è di un altro file.
      if (Math.abs(duration - current.duration) > Math.max(5, (current.duration || 0) * 0.2)) {
        return;
      }
      // La durata decodificata è esatta (quella dei metadati può essere stimata
      // sugli MP3 VBR): i tagli usano quella.
      setAudioFile((previous) =>
        previous && Math.abs((previous.duration ?? 0) - duration) > 0.05
          ? { ...previous, duration }
          : previous,
      );
    }
  }, []);

  const handleWaveformProgress = useCallback((frac) => {
    const current = audioFileRef.current;
    const job = loadJobRef.current;
    if (job?.active && current && job.fileName && job.fileName !== current.name) {
      return;
    }
    const safe = clamp01(frac);
    setLoadJob((previous) => {
      if (!previous?.active || previous.stage !== 'waveform') {
        return previous;
      }
      if (safe >= 0.95) {
        // Lettura finita: la decodifica non ha una misura → barra animata +
        // tempo che scorre (mai un 100% fermo che sembra un blocco).
        return previous.frac === null
          ? previous
          : { ...previous, frac: null, detail: 'Decodifico l’audio per la forma d’onda: intanto puoi già ascoltare e segnare i tagli.' };
      }
      // Evita re-render inutili: la barra avanza a passi di almeno 2%.
      if (previous.frac !== null && Math.abs((previous.frac ?? 0) - safe) < 0.02) {
        return previous;
      }
      return { ...previous, frac: safe };
    });
  }, []);

  const handleWaveformError = useCallback((message) => {
    const current = audioFileRef.current;
    const job = loadJobRef.current;
    if (job?.active && current && job.fileName && job.fileName !== current.name) {
      return;
    }
    setLoadJob(null);
    if (current) setPreviewFallbackSource(current.objectUrl);
    setWaveformError(
      'Anteprima grafica non disponibile per questo file su questo browser, ma taglio ed export restano attivi. ' +
      `Dettaglio: ${message || 'decodifica non riuscita'}`,
    );
  }, []);

  // La riproduzione emette timeupdate a ogni frame: aggiornare lo stato 60
  // volte al secondo ri-renderizza tutta l'app (jank sui dispositivi deboli).
  // 4 aggiornamenti/s bastano per il display; i seek passano subito.
  const handleWaveformTimeUpdate = useCallback((time) => {
    const tracker = timeUpdateRef.current;
    const now = performance.now();
    const jumped = Math.abs(time - tracker.value) > 1;
    if (!jumped && now - tracker.lastAt < 250) {
      return;
    }
    tracker.lastAt = now;
    tracker.value = time;
    setCurrentTime(time);
  }, []);

  const handleWaveformPlayStateChange = useCallback((playing) => {
    setIsPlaying(playing);
    if (!playing) {
      // In pausa il tempo mostrato deve essere esatto (non l'ultimo campione throttled).
      const exact = waveformRef.current?.getCurrentTime?.();
      if (Number.isFinite(exact)) {
        timeUpdateRef.current = { lastAt: performance.now(), value: exact };
        setCurrentTime(exact);
      }
    }
  }, []);

  const exportBitrateRef = useRef(exportBitrate);
  exportBitrateRef.current = exportBitrate;

  const handlePreviewSegment = useCallback((segmentIndex) => {
    const segment = plan.segments.find((item) => item.index === segmentIndex);
    if (!segment) {
      return;
    }
    if (previewTimeoutRef.current) {
      window.clearTimeout(previewTimeoutRef.current);
      previewTimeoutRef.current = null;
    }
    if (previewIndex === segmentIndex) {
      waveformRef.current?.pause?.();
      setPreviewIndex(null);
      return;
    }
    waveformRef.current?.seekTo(segment.start + 0.01);
    waveformRef.current?.play?.();
    setPreviewIndex(segmentIndex);
    // A 2x l'anteprima dura metà: senza dividere per la velocità sconfinerebbe nella parte dopo.
    const rate = playbackRate > 0 ? playbackRate : 1;
    const waitMs = Math.min(15 * 60 * 1000, Math.max(500, (segment.duration * 1000) / rate));
    previewTimeoutRef.current = window.setTimeout(() => {
      waveformRef.current?.pause?.();
      setPreviewIndex(null);
      previewTimeoutRef.current = null;
    }, waitMs);
  }, [plan.segments, previewIndex, playbackRate]);

  const handleExportFormatChange = useCallback((formatId) => {
    const format = getExportFormat(formatId);
    setExportFormat(format.id);
    if (format.bitrates.length > 0 && !format.bitrates.includes(exportBitrateRef.current)) {
      setExportBitrate(format.defaultBitrate);
    }
    // Scegliere un formato = convertire: la modalità veloce (stesso formato) si spegne.
    setFastCopy(false);
    saveSetting(SPEED_CHOICE_KEY, 'convert');
  }, []);

  const handleSpeedModeChange = useCallback((fast) => {
    setFastCopy(Boolean(fast));
    saveSetting(SPEED_CHOICE_KEY, fast ? 'fast' : 'convert');
  }, []);

  // La modalità veloce esiste solo se la sorgente è già MP3/M4A.
  useEffect(() => {
    if (fastCopy && audioFile && !naturalFormatId) {
      setFastCopy(false);
    }
  }, [fastCopy, audioFile, naturalFormatId]);

  // Persiste le preferenze di export (default invariati se storage assente).
  useEffect(() => {
    saveSetting('ac-export-format', exportFormat);
  }, [exportFormat]);
  useEffect(() => {
    saveSetting('ac-export-bitrate', exportBitrate);
  }, [exportBitrate]);
  useEffect(() => {
    saveSetting('ac-fade', fadeSeconds);
  }, [fadeSeconds]);
  useEffect(() => {
    saveSetting('ac-export-dest', exportDest);
  }, [exportDest]);
  useEffect(() => {
    saveSetting('ac-cleanup-preset', cleanupPreset);
  }, [cleanupPreset]);
  useEffect(() => {
    saveSetting('ac-shorten-pauses', shortenPauses);
  }, [shortenPauses]);

  // Le anteprime A/B sono Blob in memoria: liberale quando cambiano o si chiudono.
  const cleanupPreviewRef = useRef(null);
  useEffect(() => {
    const previous = cleanupPreviewRef.current;
    cleanupPreviewRef.current = cleanupPreview;
    if (previous && previous !== cleanupPreview) {
      URL.revokeObjectURL(previous.originalUrl);
      URL.revokeObjectURL(previous.cleanedUrl);
    }
  }, [cleanupPreview]);

  // Conferme di fine operazione negli avvisi in alto: il dock in basso resta
  // solo per l'avanzamento e non copre più il pannello «Scarica».
  const flashDone = useCallback((title, detail = '') => {
    notify({ kind: 'success', title, detail, duration: 5000 });
  }, [notify]);

  // Avviso di ripresa se un export precedente è stato interrotto.
  useEffect(() => {
    const checkpoint = readCheckpoint();
    const showCheckpointNotice = () => {
      if (!checkpoint || !(checkpoint.total >= 2)) return;
      const done = checkpoint.doneCount ?? checkpoint.doneNames?.length ?? 0;
      // Il browser ha chiuso la pagina durante un export (quasi sempre memoria
      // piena su telefono/tablet): lo si dice subito, con cosa fare.
      const advice = checkpoint.destMode === 'folder'
        ? 'Riapri lo stesso file e premi «Taglia e scarica»: le parti già salvate nella cartella vengono saltate.'
        : 'Riapri lo stesso file e premi di nuovo «Taglia e scarica». Se succede ancora, chiudi le altre app e schede oppure dividi in più parti.';
      setResumeNotice(
        `L’ultimo export di «${checkpoint.baseName ?? 'audio'}» si è interrotto (${done} di ${checkpoint.total} parti pronte). ${advice}`,
      );
      notify({
        kind: 'info',
        title: 'L’ultimo export si è interrotto',
        detail: `${done} di ${checkpoint.total} parti pronte, probabilmente per memoria piena. ${advice}`,
        duration: 0,
      });
      if (checkpoint.destMode !== 'folder') {
        clearCheckpoint();
      }
    };
    if (!touchUi) {
      showCheckpointNotice();
      return undefined;
    }
    // Telefoni/tablet: se le parti pronte sono salvate, l'avviso dice come
    // riprendere davvero (stesso file → tagli ripristinati → parti saltate).
    let cancelled = false;
    getExportJobStore().getPending().then(async (job) => {
      if (cancelled) return;
      // Niente da riprendere (nessuna parte salvata, es. Safari in navigazione
      // privata che rifiuta i Blob in IndexedDB) o audio ripulito: avviso classico.
      if (!job || job.ui?.cleaned || completedParts(job).length === 0) {
        if (job) await getExportJobStore().discard();
        showCheckpointNotice();
        return;
      }
      pendingJobRef.current = job;
      if (checkpoint?.destMode !== 'folder') clearCheckpoint();
      const done = completedParts(job).length;
      const total = Number(job.total) || done;
      const name = job.source?.name || 'audio';
      const where = job.persist === 'delivery' ? 'sono già nella cartella Download' : 'sono salvate su questo dispositivo';
      const next = done > 0 ? `riparte dalla parte ${Math.min(total, done + 1)}` : 'riparte da capo';
      setResumeNotice(
        `Export interrotto (${done} di ${total} parti pronte). Riapri «${name}»: tagli e impostazioni tornano come prima e «Taglia e scarica» ${next}.`,
      );
      notify({
        kind: 'info',
        title: 'Export interrotto: puoi riprenderlo',
        detail: `${done} di ${total} parti di «${name}» ${where}. Riapri lo stesso file: tagli e impostazioni tornano come prima e «Taglia e scarica» ${next}.`,
        action: {
          label: 'Elimina parti salvate',
          onClick: () => {
            pendingJobRef.current = null;
            setResumeNotice('');
            getExportJobStore().discard();
          },
        },
        duration: 0,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [notify, touchUi, getExportJobStore]);

  // Wake lock + avviso uscita durante QUALUNQUE elaborazione lunga (export,
  // pulizia, silenzi, download motore): lo schermo spento sospende la tab.
  const longWorkActive = isExporting || Boolean(task) || engineInfo.phase === 'downloading'
    || engineInfo.phase === 'compiling' || Boolean(loadJob?.active && loadJob.stage !== 'waveform');
  const wakeHeld = useWakeLock(longWorkActive);

  // Chrome Android: export e operazioni del motore continuano con l'app in
  // secondo piano (tono a 30 Hz + notifica multimediale, lib/backgroundWork.js).
  // iPad/iPhone e desktop: nulla cambia.
  const backgroundOutcomeRef = useRef(null);
  const backgroundActive = isExporting || Boolean(task && task.kind !== 'storage');
  const backgroundProgress = exportDetail?.active
    ? (exportDetail.stage === 'segments' ? exportDetail.frac : null)
    : (task && Number.isFinite(task.frac) ? task.frac : null);
  let backgroundMeta = null;
  if (exportDetail?.active) {
    const partNumber = Math.min((exportDetail.segIndex ?? 0) + 1, exportDetail.segCount || 1);
    const eta = Number.isFinite(exportDetail.etaMs) ? formatDurationShort(exportDetail.etaMs / 1000) : null;
    backgroundMeta = exportDetail.stage === 'engine'
      ? { title: 'Preparo il motore…', artist: `${exportDetail.segCount} parti da creare` }
      : exportDetail.stage === 'finalizing'
        ? { title: 'Finalizzo…', artist: `${exportDetail.segCount} parti pronte` }
        : {
          title: `Taglio in corso · ${Math.floor((backgroundProgress ?? 0) * 100)}%`,
          artist: `Parte ${partNumber} di ${exportDetail.segCount}${eta ? ` · restano ~${eta}` : ''}`,
        };
  } else if (task) {
    backgroundMeta = {
      title: `${task.title}${backgroundProgress !== null ? ` · ${Math.floor(backgroundProgress * 100)}%` : ''}`,
      artist: 'Audio Cutter',
    };
  }
  const background = useBackgroundWork({ active: backgroundActive, meta: backgroundMeta, outcomeRef: backgroundOutcomeRef });
  const backgroundProgressRef = useRef(null);
  backgroundProgressRef.current = backgroundProgress;
  const backgroundStateRef = useRef('off');
  backgroundStateRef.current = background.supported && background.enabled ? background.state : 'off';

  useEffect(() => {
    if (!isExporting && !task) {
      return undefined;
    }
    const handler = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isExporting, task]);

  // Telefoni/tablet in secondo piano. iPadOS sospende Safari in pochi secondi;
  // Chrome Android congela pagina e worker, salvo con il lavoro in background
  // attivo (sopra). A riposo si libera subito la memoria del motore, così il
  // sistema chiude la scheda molto più di rado; durante un lavoro, al ritorno
  // si dice se è continuato o se era in pausa (export e analisi contano solo
  // il tempo attivo).
  const longWorkRef = useRef(false);
  longWorkRef.current = longWorkActive;
  useEffect(() => {
    if (!touchUi && !background.supported) {
      return undefined;
    }
    let hiddenAt = 0;
    let hiddenDuringWork = false;
    let progressAtHide = null;
    let backgroundAtHide = 'off';
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        hiddenDuringWork = longWorkRef.current;
        progressAtHide = backgroundProgressRef.current;
        backgroundAtHide = backgroundStateRef.current;
        if (!isBusyRef.current && !waveformDecodePendingRef.current && !isRecorderBusyRef.current && releaseIdleEngine()) {
          mountRef.current = { ffmpeg: null, blob: null, dir: '', path: '', memfs: false };
        }
        return;
      }
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      if (!hiddenDuringWork || !longWorkRef.current || away < 3000) {
        return;
      }
      const progressNow = backgroundProgressRef.current;
      const measured = Number.isFinite(progressAtHide) && Number.isFinite(progressNow);
      const advanced = measured && progressNow - progressAtHide >= 0.01;
      const backgroundNow = backgroundStateRef.current;
      const backgroundWasOn = backgroundAtHide === 'running' || backgroundAtHide === 'starting';
      if (advanced) {
        notify({
          kind: 'info',
          title: 'Il lavoro è continuato in background',
          detail: `Mentre eri via: da ${Math.floor(progressAtHide * 100)}% a ${Math.floor(progressNow * 100)}%.`,
          duration: 5000,
        });
      } else if (backgroundNow === 'interrupted' || backgroundNow === 'blocked') {
        notify({
          kind: 'info',
          title: 'Lavoro in pausa mentre eri via',
          detail: 'Un’altra app ha usato l’audio (o l’hai messo in pausa dalla notifica): tocca «Riattiva» nel pannello per farlo continuare anche fuori dall’app.',
          duration: 8000,
        });
      } else if (measured || !backgroundWasOn) {
        // Fermo anche con il lavoro in background attivo (il sistema ha sospeso
        // Chrome lo stesso): stesso messaggio onesto di prima.
        notify({
          kind: 'info',
          title: 'Elaborazione ripresa',
          detail: 'Con l’app in secondo piano il sistema mette in pausa il lavoro: ora continua da dove era arrivato.',
          duration: 5000,
        });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [touchUi, background.supported, releaseIdleEngine, notify]);

  // Motore in background appena il file è pronto (e la forma d'onda ha finito
  // di decodificare, per non sommare i picchi di memoria): quando l'utente
  // preme "Taglia e scarica" il motore è già lì. Su mobile/PC deboli viene
  // caricato solo quando serve; evita il costo residente del warm-up.
  const waveformPending = Boolean(loadJob?.active);
  useEffect(() => {
    if (!audioFile || waveformPending || waveformDecodePending || engineInfo.phase !== 'idle' || !shouldWarmEngineInBackground()) {
      return undefined;
    }
    const handle = window.setTimeout(() => {
      ensureEngineReady().catch(() => {
        // l'errore resta visibile nel chip del motore, con "Riprova"
      });
    }, 600);
    return () => window.clearTimeout(handle);
  }, [audioFile, waveformPending, waveformDecodePending, engineInfo.phase, ensureEngineReady]);

  // Mobile/PC deboli: niente compilazione anticipata, ma i 32 MB del motore si
  // scaricano subito in cache (zero RAM residente). "Taglia e scarica" non
  // aspetta più la rete: resta solo l'avvio del motore, pochi secondi.
  useEffect(() => {
    if (!audioFile || waveformPending || waveformDecodePending || engineInfo.phase !== 'idle' || engineInfo.cached
      || shouldWarmEngineInBackground() || !shouldPrefetchEngine()) {
      return undefined;
    }
    const handle = window.setTimeout(() => {
      prefetchEngine().catch(() => {
        // il download vero, al primo uso, riproverà con i suoi messaggi
      });
    }, 600);
    return () => window.clearTimeout(handle);
  }, [audioFile, waveformPending, waveformDecodePending, engineInfo.phase, engineInfo.cached, prefetchEngine]);

  useEffect(() => {
    const target = exportButtonRef.current;
    if (!target || typeof IntersectionObserver !== 'function') {
      setExportButtonInView(false);
      return undefined;
    }
    const observer = new IntersectionObserver(([entry]) => {
      setExportButtonInView(Boolean(entry?.isIntersecting));
    }, { threshold: 0.6 });
    observer.observe(target);
    return () => observer.disconnect();
  }, [audioFile, isExporting]);

  // Colonna «Scarica» sticky (da 981 px) senza scroll interno: se è più alta
  // dello schermo si aggancia dal fondo (top negativo), così il pulsante finale
  // non esce mai dalla vista. Serve anche a sapere se il pannello è a vista.
  useEffect(() => {
    const column = summaryStackRef.current;
    if (!column) {
      setSummaryInView(false);
      return undefined;
    }
    const GAP = 24;
    const place = () => {
      const top = Math.min(GAP, window.innerHeight - column.offsetHeight - GAP);
      column.style.setProperty('--summary-top', `${Math.round(top)}px`);
    };
    place();
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
    resizeObserver?.observe(column);
    window.addEventListener('resize', place);
    const viewObserver = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(([entry]) => setSummaryInView(Boolean(entry?.isIntersecting)))
      : null;
    viewObserver?.observe(column);
    return () => {
      resizeObserver?.disconnect();
      viewObserver?.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [audioFile]);

  const taskAbortRef = useRef(false);
  const taskGateRef = useRef(null);
  const taskStageRef = useRef('');

  /**
   * Esegue un'operazione del motore con stato SEMPRE visibile: fase motore
   * (download/compilazione reali), poi avanzamento misurato sui secondi di
   * audio elaborati, velocità ed ETA. Annullabile.
   */
  async function runEngineTask({ kind, title, durationSeconds, keepBusy = false }, work) {
    if (waveformDecodePendingRef.current) throw new Error('Attendi il completamento della forma d’onda prima di elaborare l’audio.');
    const startedAt = Date.now();
    const gate = createAbortGate();
    taskGateRef.current = gate;
    taskStageRef.current = 'engine';
    taskAbortRef.current = false;
    isBusyRef.current = true;
    setIsBusy(true);
    setErrorText('');
    background.startNow({ title, artist: 'Audio Cutter' });
    setTask({ kind, title, stage: 'engine', frac: null, detail: '', startedAt, speed: 0, etaMs: null });
    try {
      // Annullare durante il download del motore sblocca subito la UI senza
      // buttare il download (che continua e resta pronto per dopo).
      const ffmpeg = await Promise.race([ensureEngineReady(), gate.promise]);
      if (taskAbortRef.current) {
        throw new Error('Operazione annullata.');
      }
      taskStageRef.current = 'running';
      const inputPath = await ensureInputMounted(ffmpeg);
      if (taskAbortRef.current) throw new Error('Operazione annullata.');
      const runStartedAt = performance.now();
      taskStageRef.current = 'running';
      setTask((previous) => previous ? { ...previous, stage: 'running', frac: 0 } : previous);
      const onProgress = (frac, seconds) => {
        const speed = speedFactor(seconds, performance.now() - runStartedAt);
        const etaMs = etaMsFromSpeed({ remainingSeconds: Math.max(0, durationSeconds - seconds), speed });
        setTask((previous) => previous
          ? { ...previous, frac: frac === null ? null : Math.min(0.99, frac), speed, etaMs, processedSeconds: seconds }
          : previous);
      };
      const result = await work({ ffmpeg, inputPath, onProgress });
      backgroundOutcomeRef.current = { title: `${title}: fatto`, artist: 'Audio Cutter' };
      return result;
    } catch (error) {
      backgroundOutcomeRef.current = { title: `${title}: interrotto`, artist: 'Apri Audio Cutter' };
      if (taskAbortRef.current) {
        const cancelled = new Error('Operazione annullata.');
        cancelled.cancelled = true;
        throw cancelled;
      }
      if (ffmpegRef.current?.loaded === false) {
        resetAfterAbort();
        mountRef.current = { ffmpeg: null, blob: null, dir: '', path: '', memfs: false };
      }
      throw error;
    } finally {
      taskAbortRef.current = false;
      taskGateRef.current = null;
      taskStageRef.current = '';
      setTask(null);
      if (!keepBusy) {
        isBusyRef.current = false;
        setIsBusy(false);
      }
    }
  }

  function handleCancelTask() {
    taskAbortRef.current = true;
    setStatusText('Annullo l’operazione…');
    taskGateRef.current?.abort();
    if (taskStageRef.current === 'running') {
      // Terminate interrompe l'exec in corso; il motore si ricrea al prossimo uso.
      resetAfterAbort();
      mountRef.current = { ffmpeg: null, blob: null, dir: '', path: '', memfs: false };
    }
  }

  function failureMessage(error, fallback, tailText = '') {
    return describeFfmpegFailure(`${tailText}\n${error?.message ?? ''}`) || error?.message || fallback;
  }

  async function handleDetectSilences() {
    if (!audioFile || isBusyRef.current) {
      return;
    }
    const duration = audioFile.duration;
    setStatusText('Cerco le pause lunghe nell’audio…');
    try {
      const silences = await runEngineTask(
        { kind: 'silence', title: 'Cerco le pause per creare i capitoli', durationSeconds: duration },
        async ({ ffmpeg, inputPath, onProgress }) => {
          const filter = buildSilenceDetectFilter({
            thresholdDb: silenceThresholdDb,
            minSilenceSeconds: silenceMinDuration,
          });
          const result = await runFfmpeg(ffmpeg, [
            '-hide_banner',
            '-i',
            inputPath,
            '-af',
            filter,
            '-f',
            'null',
            '-',
          ], { durationSeconds: duration, onProgress, captureLog: (line) => line.includes('silence_') });
          if (result.exitCode !== 0) {
            throw new Error(describeFfmpegFailure(result.tailText) || 'Analisi dei silenzi non riuscita.');
          }
          return parseSilenceLog(result.logText);
        },
      );
      const cutPositions = silencesToCutPoints({
        silences,
        duration,
        minSegmentLength: silenceMinSegment,
      });

      if (cutPositions.length === 0) {
        setLastDetectionSummary(
          `Nessun taglio utile con soglia ${silenceThresholdDb} dB e pausa ≥ ${silenceMinDuration}s. Prova ad abbassare la pausa o ad alzare la soglia.`,
        );
        setStatusText('Analisi completata: nessuna pausa adatta.');
        return;
      }

      setMode('custom');
      setCutsHistory((previous) => [...previous.slice(-19), customCuts]);
      setCustomCuts(
        cutPositions.map((position) => ({
          id: createPointId(),
          value: formatClock(position),
          position,
        })),
      );

      setLastDetectionSummary(
        `${cutPositions.length === 1 ? '1 taglio automatico' : `${cutPositions.length} tagli automatici`} da `
        + `${silences.length === 1 ? '1 pausa rilevata' : `${silences.length} pause rilevate`}.`,
      );
      setStatusText(
        `${silences.length === 1 ? 'Rilevata 1 pausa' : `Rilevate ${silences.length} pause`}; `
        + `${cutPositions.length === 1 ? 'suggerito 1 punto' : `suggeriti ${cutPositions.length} punti`} di taglio.`,
      );
      setTechnicalLog(
        `silencedetect: threshold=${silenceThresholdDb}dB, min=${silenceMinDuration}s → ${silences.length} gap.`,
      );
      flashDone(
        `${cutPositions.length === 1 ? '1 taglio creato' : `${cutPositions.length} tagli creati`} dalle pause`,
        'Controllali sulla forma d’onda e trascinali se serve.',
      );
    } catch (error) {
      if (error?.cancelled) {
        setStatusText('Ricerca delle pause annullata.');
        return;
      }
      console.error(error);
      setErrorText(failureMessage(error, 'Non sono riuscito ad analizzare i silenzi.'));
      setStatusText('Analisi dei silenzi non completata.');
    }
  }

  function cleanupSpeedKey(presetId) {
    return `cleanup-${presetId}`;
  }

  const cleanupEstimateLabel = useMemo(() => {
    const seconds = estimateCleanupSeconds(cleanupPreset, audioFile?.duration ?? 0, {
      mobile: isMobileDevice(),
      measuredSpeed: Number(readSpeedMemory()[cleanupSpeedKey(cleanupPreset)]) || 0,
    });
    if (!seconds) {
      return '';
    }
    return `${seconds < 8 ? 'pochi secondi' : `~${formatDurationShort(seconds)}`}${engineInfo.phase !== 'ready' ? ' + preparazione motore' : ''}`;
    // appliedCleanup: ricalcola dopo una pulizia (velocità appena misurata).
  }, [cleanupPreset, audioFile?.duration, engineInfo.phase, appliedCleanup]);

  async function handleApplyCleanup() {
    if (!audioFile || isBusyRef.current) {
      return;
    }
    const preset = getCleanupPreset(cleanupPreset);
    if (!preset || preset.filters.length === 0) {
      return;
    }
    const sourceAudio = audioFile;
    const audioDuration = sourceAudio.duration || 60;
    const changesTimeline = cleanupChangesTimeline({ shortenPauses });
    const cleanedVirtualName = `cleaned-${Date.now()}.m4a`;
    let cleanedObjectUrl = '';
    let measuredSpeed = 0;
    const metadataAbort = new AbortController();
    setCleanupPreview(null);
    waveformRef.current?.pause?.();
    setStatusText(`Applico "${preset.label}" su ${formatClock(audioDuration)} di audio…`);

    try {
      const cleanedBlob = await runEngineTask(
        { kind: 'cleanup', title: `Pulizia audio: ${preset.label}`, durationSeconds: audioDuration, keepBusy: true },
        async ({ ffmpeg, inputPath, onProgress }) => {
          try {
            const startedAt = performance.now();
            assertOutputBudget(audioDuration * preset.bitrateKbps * 1000 / 8);
            const result = await runFfmpeg(ffmpeg, [
              '-hide_banner',
              '-i',
              inputPath,
              '-map',
              '0:a:0',
              '-vn',
              '-af',
              buildCleanupFilter(cleanupPreset, { shortenPauses }),
              ...buildCleanupOutputArgs(cleanupPreset),
              cleanedVirtualName,
            ], { durationSeconds: audioDuration, onProgress, maxOutputBytes: outputMemoryPolicy().segmentBytes });
            if (result.exitCode !== 0) {
              throw new Error(describeFfmpegFailure(result.tailText) || 'Pulizia audio non riuscita: FFmpeg ha restituito un errore.');
            }
            measuredSpeed = speedFactor(audioDuration, performance.now() - startedAt);
            const cleanedData = await readAudioOutput(ffmpeg, cleanedVirtualName);
            return new Blob([cleanedData], { type: 'audio/mp4' });
          } finally {
            // Il risultato vive nel Blob (montato via WORKERFS al prossimo uso):
            // niente copia residente nella memoria wasm.
            await safeDelete(ffmpeg, cleanedVirtualName);
          }
        },
      );
      if (audioFileRef.current?.blob !== sourceAudio.blob) return;
      rememberSpeed(cleanupSpeedKey(cleanupPreset), measuredSpeed);
      cleanedObjectUrl = URL.createObjectURL(cleanedBlob);
      loadAbortRef.current = metadataAbort;

      let probedDuration = NaN;
      try {
        probedDuration = await readAudioDurationFromBrowser(cleanedObjectUrl, 'audio/mp4', { signal: metadataAbort.signal });
      } catch {
        probedDuration = NaN;
      }
      if (metadataAbort.signal.aborted || audioFileRef.current?.blob !== sourceAudio.blob) {
        URL.revokeObjectURL(cleanedObjectUrl);
        return;
      }
      const newDuration = changesTimeline && Number.isFinite(probedDuration) && probedDuration > 0
        ? probedDuration
        : sourceAudio.duration;

      setOriginalAudioBackup((previousBackup) => {
        if (previousBackup) {
          return previousBackup;
        }
        return {
          objectUrl: sourceAudio.objectUrl,
          blob: sourceAudio.blob,
          extension: sourceAudio.extension,
          detectedContainer: sourceAudio.detectedContainer ?? null,
          duration: sourceAudio.duration,
          formatLabel: sourceAudio.formatLabel,
          mimeType: sourceAudio.mimeType,
          size: sourceAudio.size,
          baseName: sourceAudio.baseName,
          name: sourceAudio.name,
          lastModified: sourceAudio.lastModified ?? null,
          browserPlayable: sourceAudio.browserPlayable,
          previewOnly: sourceAudio.previewOnly,
          previewBlob: sourceAudio.previewBlob ?? null,
        };
      });

      // L'objectUrl dell'originale resta vivo dentro il backup; una pulizia
      // successiva (su audio già pulito) può revocare l'intermedio.
      if (originalAudioBackup && sourceAudio.objectUrl !== originalAudioBackup.objectUrl) {
        URL.revokeObjectURL(sourceAudio.objectUrl);
      }
      objectUrlRef.current = cleanedObjectUrl;

      const nextAudio = {
        ...sourceAudio,
        objectUrl: cleanedObjectUrl,
        extension: '.m4a',
        detectedContainer: 'mp4',
        duration: newDuration,
        formatLabel: `${preset.label} · AAC ${preset.bitrateKbps}k${preset.mono ? ' mono' : ''}`,
        mimeType: 'audio/mp4',
        size: cleanedBlob.size,
        name: `${sourceAudio.baseName || stripExtension(sourceAudio.name)}.m4a`,
        blob: cleanedBlob,
        browserPlayable: true,
        previewOnly: false,
        previewBlob: null,
      };
      audioFileRef.current = nextAudio;
      savedAudioRef.current = { id: null, blob: null };
      setAudioFile(nextAudio);
      if (changesTimeline) {
        // Le pause accorciate spostano i tempi: i vecchi punti non corrispondono più.
        setCustomCuts([]);
        setBookmarks([]);
        setLoopRegion(null);
        setLoopDraft(null);
      }
      setCurrentTime(0);
      setIsPlaying(false);
      setLastDetectionSummary('');
      setAppliedCleanup({ presetId: preset.id, label: preset.label, shortenPauses: changesTimeline });
      const tookLabel = measuredSpeed > 0 ? formatDurationShort(audioDuration / measuredSpeed) : '';
      setStatusText(
        `Pulizia applicata (${preset.label}${changesTimeline ? ', pause accorciate' : ''}). `
        + (changesTimeline ? 'Durata aggiornata: rimetti i tagli.' : 'Tagli e segnalibri conservati.'),
      );
      setTechnicalLog(`cleanup ${preset.id}: ${formatSpeedFactor(measuredSpeed) ?? '—'} tempo reale.`);
      flashDone(`Pulizia applicata: ${preset.label}`, tookLabel ? `Completata in ${tookLabel}` : '');
    } catch (error) {
      if (cleanedObjectUrl) {
        URL.revokeObjectURL(cleanedObjectUrl);
      }
      if (error?.cancelled) {
        setStatusText('Pulizia annullata: il file originale è invariato.');
        return;
      }
      console.error(error);
      setErrorText(failureMessage(error, 'Pulizia dell’audio non completata.'));
      setStatusText('Pulizia non completata.');
    } finally {
      metadataAbort.abort();
      if (loadAbortRef.current === metadataAbort) loadAbortRef.current = null;
      isBusyRef.current = false;
      setIsBusy(false);
    }
  }

  /**
   * Anteprima A/B: 20 s dalla posizione attuale, originale e pulito codificati
   * allo stesso modo. Pre-roll di 4 s scartato: denoise adattivo e livellatore
   * hanno bisogno di qualche secondo per "sentire" il rumore e il livello,
   * così l'anteprima suona come il risultato sul file intero.
   */
  async function handleCleanupPreview() {
    const sourceAudio = audioFileRef.current;
    if (!sourceAudio || isBusyRef.current) {
      return;
    }
    const preset = getCleanupPreset(cleanupPreset);
    if (!preset || preset.filters.length === 0) {
      return;
    }
    waveformRef.current?.pause?.();
    const clipSeconds = Math.min(20, Math.max(1, sourceAudio.duration));
    const position = waveformRef.current?.getCurrentTime?.() ?? currentTime;
    const start = clamp(position, 0, Math.max(0, sourceAudio.duration - clipSeconds));
    const preroll = Math.min(4, start);
    const stamp = Date.now();
    const originalName = `ab-original-${stamp}.m4a`;
    const cleanedName = `ab-cleaned-${stamp}.m4a`;
    const commonOut = ['-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '160k'];
    try {
      const clips = await runEngineTask(
        { kind: 'cleanup-preview', title: `Anteprima A/B: ${preset.label}`, durationSeconds: clipSeconds * 2 },
        async ({ ffmpeg, inputPath, onProgress }) => {
          try {
            const original = await runFfmpeg(ffmpeg, [
              '-hide_banner',
              '-ss', start.toFixed(3),
              '-t', clipSeconds.toFixed(3),
              '-i', inputPath,
              '-map', '0:a:0', '-vn',
              ...(preset.mono ? ['-ac', '1'] : []),
              ...commonOut,
              originalName,
            ], { durationSeconds: clipSeconds, onProgress: (frac, seconds) => onProgress(frac === null ? null : frac / 2, seconds) });
            if (original.exitCode !== 0) {
              throw new Error(describeFfmpegFailure(original.tailText) || 'Anteprima non riuscita.');
            }
            const cleaned = await runFfmpeg(ffmpeg, [
              '-hide_banner',
              '-ss', (start - preroll).toFixed(3),
              '-t', (clipSeconds + preroll).toFixed(3),
              '-i', inputPath,
              '-map', '0:a:0', '-vn',
              '-af', `${buildCleanupFilter(cleanupPreset)},atrim=start=${preroll.toFixed(3)},asetpts=PTS-STARTPTS`,
              ...(preset.mono ? ['-ac', '1'] : []),
              ...commonOut,
              cleanedName,
            ], {
              durationSeconds: clipSeconds,
              onProgress: (frac, seconds) => onProgress(frac === null ? null : 0.5 + frac / 2, clipSeconds + seconds),
            });
            if (cleaned.exitCode !== 0) {
              throw new Error(describeFfmpegFailure(cleaned.tailText) || 'Anteprima non riuscita.');
            }
            const originalData = await readAudioOutput(ffmpeg, originalName);
            const cleanedData = await readAudioOutput(ffmpeg, cleanedName);
            return {
              original: new Blob([originalData], { type: 'audio/mp4' }),
              cleaned: new Blob([cleanedData], { type: 'audio/mp4' }),
            };
          } finally {
            await safeDelete(ffmpeg, originalName);
            await safeDelete(ffmpeg, cleanedName);
          }
        },
      );
      if (audioFileRef.current?.blob !== sourceAudio.blob) {
        return;
      }
      setCleanupPreview({
        presetId: preset.id,
        label: preset.label,
        start,
        duration: clipSeconds,
        originalUrl: URL.createObjectURL(clips.original),
        cleanedUrl: URL.createObjectURL(clips.cleaned),
      });
      setStatusText(`Anteprima pronta: confronta originale e "${preset.label}" e poi applica a tutto il file.`);
    } catch (error) {
      if (error?.cancelled) {
        setStatusText('Anteprima annullata.');
        return;
      }
      console.error(error);
      setErrorText(failureMessage(error, 'Anteprima non riuscita.'));
    }
  }

  const refreshProjects = useCallback(async () => {
    setProjectsLoading(true);
    setProjectsError('');
    try {
      const list = await listProjects();
      setProjects(list);
    } catch (error) {
      console.error(error);
      setProjectsError(error.message || 'Non sono riuscito a leggere i progetti salvati.');
    } finally {
      setProjectsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeCapture === 'library') {
      refreshProjects();
    }
  }, [activeCapture, refreshProjects]);

  /**
   * Operazioni su IndexedDB (salva/apri/duplica): non misurabili a byte, ma
   * con file grandi su telefono durano secondi. Stato visibile nel dock con
   * tempo che scorre, mai uno schermo muto.
   */
  async function runStorageTask({ title, detail }, work) {
    isBusyRef.current = true;
    setIsBusy(true);
    setTask({ kind: 'storage', title, detail, frac: null, stage: 'running', startedAt: Date.now(), cancellable: false });
    try {
      return await work();
    } finally {
      setTask(null);
      isBusyRef.current = false;
      setIsBusy(false);
    }
  }

  async function handleSaveProject() {
    if (!audioFile || isBusyRef.current) {
      return;
    }
    setSaveStatus('Salvo il progetto…');
    try {
      await runStorageTask(
        {
          title: currentProjectId ? 'Aggiorno il progetto salvato' : 'Salvo il progetto nel browser',
          detail: `${formatBytes(audioFile.size)} di audio + tagli e segnalibri`,
        },
        () => saveProjectNow(),
      );
    } catch (error) {
      console.error(error);
      setSaveStatus('');
      const isQuota = error?.name === 'QuotaExceededError' || /quota|spazio/i.test(error?.message ?? '');
      setErrorText(
        isQuota
          ? 'Spazio esaurito in IndexedDB. Elimina vecchi progetti dalla libreria e riprova.'
          : error.message || 'Salvataggio progetto non riuscito.',
      );
    }
  }

  async function saveProjectNow() {
    // Ordine a costo zero: blob già in mano > File originale > rilettura.
    // (Niente fetch→blob duplicato in RAM quando evitabile.)
    const sameAsSource = Boolean(sourceFileRef.current)
      && audioFile.name === sourceFileRef.current.name
      && audioFile.size === sourceFileRef.current.size
      && audioFile.lastModified !== undefined
      && audioFile.lastModified === sourceFileRef.current.lastModified;
    const audioBlob = audioFile.blob
      ?? (sameAsSource
        ? sourceFileRef.current
        : await (await fetch(audioFile.objectUrl)).blob());
    const audioUnchanged = currentProjectId && savedAudioRef.current.id === currentProjectId
      && savedAudioRef.current.blob === audioBlob;
    if (!audioUnchanged) await assertStorageFor(audioBlob.size);
    const now = Date.now();
    const record = await saveStoredProject({
      id: currentProjectId ?? undefined,
      name: audioFile.baseName || audioFile.name,
      audioName: audioFile.name,
      audioExtension: audioFile.extension,
      audioMimeType: audioFile.mimeType,
      formatLabel: audioFile.formatLabel,
      duration: audioFile.duration,
      audioBlob: audioUnchanged ? undefined : audioBlob,
      size: audioBlob.size,
      mode,
      equalParts,
      exportFormat,
      exportBitrate,
      fadeSeconds,
      customCuts: customCuts.map((cut) => ({
        id: cut.id,
        value: cut.value,
        position:
          typeof cut.position === 'number' && Number.isFinite(cut.position)
            ? cut.position
            : null,
      })),
      bookmarks: bookmarks.map((bookmark) => ({
        id: bookmark.id,
        position: bookmark.position,
        note: bookmark.note ?? '',
      })),
      segmentNames,
      createdAt: currentProjectId ? undefined : now,
    });
    savedAudioRef.current = { id: record.id, blob: audioBlob };
    setCurrentProjectId(record.id);
    setSaveStatus('Progetto salvato.');
    flashDone('Progetto salvato', 'Lo ritrovi in «Progetti salvati», anche offline.');
    window.setTimeout(() => setSaveStatus(''), 2500);
  }

  async function handleOpenProject(projectId) {
    if (!projectId || isBusyRef.current) {
      return;
    }
    try {
      const record = await runStorageTask(
        { title: 'Apro il progetto salvato', detail: 'Leggo audio e tagli dal browser…' },
        () => loadStoredProject(projectId),
      );
      if (!record || !record.audioBlob) {
        setProjectsError('Progetto non trovato o corrotto.');
        return;
      }

      const file = new File([record.audioBlob], record.audioName || `${record.name}.bin`, {
        type: record.audioMimeType || record.audioBlob.type,
      });
      setActiveCapture('none');
      const loaded = await analyzeFile(file);
      if (!loaded) {
        setCurrentProjectId(null);
        return;
      }
      savedAudioRef.current = { id: record.id, blob: file };
      setCurrentProjectId(record.id);
      if (record.mode === 'equal' || record.mode === 'custom') {
        setMode(record.mode);
      }
      if (Array.isArray(record.customCuts) && record.customCuts.length > 0) {
        setCustomCuts(
          record.customCuts.map((cut) => ({
            id: cut.id ?? createPointId(),
            value: cut.value ?? '',
            position:
              typeof cut.position === 'number' && Number.isFinite(cut.position)
                ? cut.position
                : null,
          })),
        );
      }
      if (Array.isArray(record.bookmarks) && record.bookmarks.length > 0) {
        setBookmarks(
          record.bookmarks.map((bookmark) => ({
            id: bookmark.id ?? createPointId(),
            position: bookmark.position,
            note: bookmark.note ?? '',
          })),
        );
      }
      if (typeof record.equalParts === 'number' && record.equalParts > 0) {
        setEqualParts(record.equalParts);
      }
      // Impostazioni export salvate col progetto (vecchi record: default invariati).
      if (typeof record.exportFormat === 'string') {
        // Solo il formato di conversione: la modalità veloce/converti resta quella scelta.
        setExportFormat(getExportFormat(record.exportFormat).id);
      }
      if (typeof record.exportBitrate === 'number' && record.exportBitrate > 0) {
        setExportBitrate(record.exportBitrate);
      }
      if (typeof record.fadeSeconds === 'number' && record.fadeSeconds >= 0) {
        setFadeSeconds(Math.min(2, Math.max(0, record.fadeSeconds)));
      }
      if (record.segmentNames && typeof record.segmentNames === 'object') {
        setSegmentNames(record.segmentNames);
      }
    } catch (error) {
      console.error(error);
      setProjectsError(error.message || 'Non sono riuscito ad aprire il progetto.');
    }
  }

  async function handleRenameProject(projectId, currentName) {
    if (!projectId || isBusyRef.current) {
      return;
    }
    const next = window.prompt('Rinomina progetto:', currentName || '');
    if (next === null) {
      return;
    }
    const name = next.trim();
    if (!name) {
      return;
    }
    try {
      const record = await runStorageTask(
        { title: 'Rinomino il progetto', detail: 'Aggiorno il nome salvato…' },
        () => renameStoredProject(projectId, name),
      );
      if (!record) {
        setProjectsError('Progetto non trovato.');
        return;
      }
      await refreshProjects();
    } catch (error) {
      console.error(error);
      setProjectsError(error.message || 'Rinomina non riuscita.');
    }
  }

  async function handleDuplicateProject(projectId) {
    if (!projectId || isBusyRef.current) {
      return;
    }
    try {
      await runStorageTask(
        { title: 'Duplico il progetto', detail: 'Leggo e copio audio e tagli…' },
        async () => {
          const record = await loadStoredProject(projectId);
          if (!record) {
            throw new Error('Progetto non trovato.');
          }
          // La copia ricopia l'intero blob: stesso pre-check quota del salvataggio.
          await assertStorageFor(record.size ?? record.audioBlob?.size ?? 0);
          const { id: _dropped, ...rest } = record;
          return saveStoredProject({ ...rest, id: undefined, name: `${record.name || 'Progetto'} (copia)`, createdAt: Date.now() });
        },
      );
      await refreshProjects();
    } catch (error) {
      console.error(error);
      const isQuota = error?.name === 'QuotaExceededError' || /quota|spazio/i.test(error?.message ?? '');
      setProjectsError(
        isQuota
          ? 'Spazio esaurito in IndexedDB. Elimina vecchi progetti e riprova.'
          : error.message || 'Duplicazione non riuscita.',
      );
    }
  }

  async function handleDeleteProject(projectId) {
    if (!projectId || isBusyRef.current) {
      return;
    }
    const confirmed = window.confirm('Eliminare definitivamente questo progetto?');
    if (!confirmed) {
      return;
    }
    try {
      await runStorageTask(
        { title: 'Elimino il progetto', detail: 'Rimuovo audio e tagli salvati…' },
        () => deleteStoredProject(projectId),
      );
      if (currentProjectId === projectId) {
        setCurrentProjectId(null);
      }
      await refreshProjects();
      notify({ kind: 'success', title: 'Progetto eliminato' });
    } catch (error) {
      console.error(error);
      setProjectsError(error.message || 'Eliminazione non riuscita.');
      notify({ kind: 'error', title: 'Eliminazione non riuscita', detail: error.message || '' });
    }
  }

  async function handleRecordedFile(file) {
    if (isBusyRef.current) {
      setErrorText('Attendi il completamento dell’operazione in corso.');
      return;
    }
    handleRecordingChange(false);
    setActiveCapture('none');
    setCurrentProjectId(null);
    await analyzeFile(file);
  }

  async function handleMakePlayablePreview() {
    const sourceAudio = audioFileRef.current;
    if (!sourceAudio || isBusyRef.current) {
      return;
    }
    const duration = sourceAudio.duration;
    const outputName = `preview-${Date.now()}.m4a`;
    setStatusText('Creo un’anteprima ascoltabile (solo per l’ascolto: l’export usa sempre l’originale)…');
    try {
      const previewBlob = await runEngineTask(
        { kind: 'preview', title: 'Creo l’anteprima ascoltabile', durationSeconds: duration },
        async ({ ffmpeg, inputPath, onProgress }) => {
          try {
            assertOutputBudget(duration * 48000 / 8);
            // Mono 22kHz 48k: leggera da generare e da decodificare per la forma d'onda.
            const result = await runFfmpeg(ffmpeg, [
              '-hide_banner',
              '-i', inputPath,
              '-map', '0:a:0',
              '-vn',
              '-ac', '1',
              '-ar', '22050',
              '-c:a', 'aac',
              '-aac_coder', 'fast',
              '-b:a', '48k',
              '-movflags', '+faststart',
              outputName,
            ], { durationSeconds: duration, onProgress, maxOutputBytes: outputMemoryPolicy().segmentBytes });
            if (result.exitCode !== 0) {
              throw new Error(describeFfmpegFailure(result.tailText) || 'Anteprima non riuscita.');
            }
            const data = await readAudioOutput(ffmpeg, outputName);
            return new Blob([data], { type: 'audio/mp4' });
          } finally {
            await safeDelete(ffmpeg, outputName);
          }
        },
      );
      const current = audioFileRef.current;
      if (!current || current.blob !== sourceAudio.blob) {
        return;
      }
      const previewUrl = URL.createObjectURL(previewBlob);
      if (current.objectUrl && current.objectUrl !== previewUrl) {
        URL.revokeObjectURL(current.objectUrl);
      }
      objectUrlRef.current = previewUrl;
      const nextAudio = { ...current, objectUrl: previewUrl, previewBlob, browserPlayable: true, previewOnly: true };
      audioFileRef.current = nextAudio;
      setAudioFile(nextAudio);
      setLoadJob({
        active: true,
        stage: 'waveform',
        stages: FAST_LOAD_STAGES,
        frac: 0,
        fileName: current.name,
        startedAt: Date.now(),
      });
      setStatusText('Anteprima pronta: ascolta e segna i tagli. L’export userà il file originale.');
    } catch (error) {
      if (error?.cancelled) {
        setStatusText('Anteprima annullata: puoi comunque tagliare per tempi o parti uguali.');
        return;
      }
      console.error(error);
      setErrorText(failureMessage(error, 'Anteprima non riuscita.'));
    }
  }

  async function handleExportForAiStudio() {
    if (!audioFile || isBusyRef.current) {
      return;
    }
    const duration = audioFile.duration;
    const outputName = `ai-studio-${Date.now()}.m4a`;
    const fileName = `${audioFile.baseName} - AI Studio.m4a`;
    setStatusText('Preparo una copia ottimizzata per Google AI Studio…');
    try {
      const blob = await runEngineTask(
        { kind: 'ai', title: 'Copia leggera per AI Studio', durationSeconds: duration },
        async ({ ffmpeg, inputPath, onProgress }) => {
          try {
            assertOutputBudget(duration * 32000 / 8);
            const result = await runFfmpeg(ffmpeg, [
              '-hide_banner',
              '-i',
              inputPath,
              // Catena pulita per la trascrizione: resample 16kHz e taglia-rumore basso
              // che ruba bit a 32k. Il downmix mono resta a -ac 1 (sicuro anche su mono).
              '-af',
              'aresample=16000,highpass=f=80',
              '-ac',
              '1',
              '-ar',
              '16000',
              '-c:a',
              'aac',
              '-aac_coder',
              'fast',
              '-b:a',
              '32k',
              '-movflags',
              '+faststart',
              outputName,
            ], { durationSeconds: duration, onProgress, maxOutputBytes: outputMemoryPolicy().segmentBytes });
            if (result.exitCode !== 0) {
              throw new Error(describeFfmpegFailure(result.tailText) || 'Export per AI Studio non riuscito: FFmpeg ha restituito un errore.');
            }
            const data = await readAudioOutput(ffmpeg, outputName);
            return new Blob([data], { type: 'audio/mp4' });
          } finally {
            await safeDelete(ffmpeg, outputName);
          }
        },
      );
      downloadBlob(blob, fileName);
      setStatusText(
        `Copia pronta (${formatBytes(blob.size)} · mono 16kHz AAC 32k). Caricala su AI Studio e chiedi la trascrizione.`,
      );
      setTechnicalLog(`ai-studio export: mono 16kHz AAC 32k, ${formatBytes(blob.size)}.`);
      flashDone('Copia per AI Studio scaricata', `${formatBytes(blob.size)} · mono 16 kHz`);
    } catch (error) {
      if (error?.cancelled) {
        setStatusText('Export per AI Studio annullato.');
        return;
      }
      console.error(error);
      setErrorText(failureMessage(error, 'Export per AI Studio non riuscito.'));
      setStatusText('Export per AI Studio non completato.');
    }
  }

  function handleRestoreOriginal() {
    if (!originalAudioBackup || isBusyRef.current || waveformDecodePendingRef.current) {
      return;
    }
    // L'originale vive nel suo Blob: nessuna operazione del motore necessaria,
    // verrà rimontato (zero copie) al prossimo taglio.
    if (audioFile?.objectUrl && audioFile.objectUrl !== originalAudioBackup.objectUrl) {
      URL.revokeObjectURL(audioFile.objectUrl);
    }
    objectUrlRef.current = originalAudioBackup.objectUrl;
    const restored = audioFile
      ? {
          ...audioFile,
          objectUrl: originalAudioBackup.objectUrl,
          extension: originalAudioBackup.extension,
          detectedContainer: originalAudioBackup.detectedContainer ?? null,
          duration: originalAudioBackup.duration,
          formatLabel: originalAudioBackup.formatLabel,
          mimeType: originalAudioBackup.mimeType,
          size: originalAudioBackup.size,
          baseName: originalAudioBackup.baseName ?? audioFile.baseName,
          name: originalAudioBackup.name ?? audioFile.name,
          lastModified: originalAudioBackup.lastModified ?? audioFile.lastModified,
          blob: originalAudioBackup.blob ?? null,
          browserPlayable: originalAudioBackup.browserPlayable ?? true,
          previewOnly: originalAudioBackup.previewOnly ?? false,
          previewBlob: originalAudioBackup.previewBlob ?? null,
        }
      : null;
    audioFileRef.current = restored;
    savedAudioRef.current = { id: null, blob: null };
    setAudioFile(restored);
    // Senza accorciare le pause la durata è la stessa: tagli e segnalibri restano validi.
    if (appliedCleanup?.shortenPauses !== false) {
      setCustomCuts([]);
      setBookmarks([]);
      setLoopRegion(null);
      setLoopDraft(null);
    }
    setCurrentTime(0);
    setIsPlaying(false);
    setAppliedCleanup(null);
    setCleanupPreview(null);
    setLastDetectionSummary('');
    setOriginalAudioBackup(null);
    setErrorText('');
    setStatusText('Versione originale ripristinata.');
    setTechnicalLog('cleanup: ripristino originale completato.');
  }

  useKeyboardShortcuts(
    {
      togglePlay: handleTogglePlay,
      skipBack5: () => handleSkip(-5),
      skipForward5: () => handleSkip(5),
      skipBack30: () => handleSkip(-30),
      skipForward30: () => handleSkip(30),
      slowDown: handleSlowDown,
      speedUp: handleSpeedUp,
      addCutHere: handleAddCutHere,
      addBookmarkHere: handleAddBookmarkHere,
      setLoopStart: handleSetLoopStart,
      setLoopEnd: handleSetLoopEnd,
      clearLoop: handleClearLoop,
      undoCuts: handleUndoCuts,
    },
    { enabled: Boolean(audioFile) && !isBusy },
  );

  function downloadUrl(url, filename) {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  function terminateExportHelpers() {
    for (const helper of exportHelpersRef.current) {
      try {
        helper.terminate();
      } catch {
        // già chiuso
      }
    }
    exportHelpersRef.current.clear();
  }

  function handleCancelExport() {
    exportAbortRef.current = true;
    exportIOAbortRef.current?.abort();
    setStatusText('Annullamento export in corso…');
    exportGateRef.current?.abort();
    terminateExportHelpers();
    if (exportStageRef.current !== 'engine') {
      // Interrompe un exec FFmpeg in corso; il motore verrà ricreato al prossimo uso
      // e l'audio rimontato (zero copie) da ensureInputMounted. Durante il download
      // del motore invece si abbandona solo l'attesa: il download prosegue.
      resetAfterAbort();
      mountRef.current = { ffmpeg: null, blob: null, dir: '', path: '', memfs: false };
    }
  }

  function handleDownloadSingle(part) {
    if (part?.url && part?.name) {
      downloadUrl(part.url, part.name);
    }
  }

  function handleDownloadZipAgain() {
    if (lastResult?.zipUrl && lastResult?.zipName) {
      downloadUrl(lastResult.zipUrl, lastResult.zipName);
    }
  }

  function handleSegmentNameChange(index, value) {
    setSegmentNames((previous) => ({ ...previous, [index]: value }));
  }

  function formatChapterClock(totalSeconds) {
    if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
      return '00:00';
    }
    const total = Math.floor(totalSeconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours > 0) {
      return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  async function handleCopyChapters() {
    if (plan.segments.length === 0) {
      return;
    }
    const lines = plan.segments.map((segment) => {
      const title = (segmentNames[segment.index] ?? '').trim() || `Parte ${segment.index}`;
      return `${formatChapterClock(segment.start)} ${title}`;
    });
    const text = lines.join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setChaptersStatus(`Scaletta copiata (${lines.length} capitoli).`);
    } catch {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
        setChaptersStatus(`Scaletta copiata (${lines.length} capitoli).`);
      } catch {
        setChaptersStatus('Copia non riuscita: seleziona e copia manualmente.');
      }
    }
    window.setTimeout(() => setChaptersStatus(''), 3500);
  }

  function handleImportTimestamps() {
    const raw = timestampDraft.trim();
    if (!raw || !audioFile?.duration) {
      return;
    }
    const duration = audioFile.duration;
    const found = [];
    const zeroLabels = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const match = trimmed.match(/^(\d{1,3}(?::\d{1,2}){1,2}(?:[.,]\d+)?|\d+(?:[.,]\d+)?)\s*[-–—:.)\]]?\s*(.*)$/);
      if (!match) {
        continue;
      }
      const seconds = parseTimeInput(match[1]);
      const label = (match[2] ?? '').trim().slice(0, 60);
      if (seconds === null || !Number.isFinite(seconds) || seconds < 0 || seconds >= duration - 0.24) {
        continue;
      }
      if (seconds <= 0.24) {
        // "00:00 Titolo" non è un taglio: è il nome della prima parte.
        if (label) {
          zeroLabels.push(label);
        }
        continue;
      }
      found.push({ position: seconds, label });
    }
    if (found.length === 0 && zeroLabels.length === 0) {
      setChaptersStatus('Nessun timestamp valido trovato (es. 00:00 Intro, 12:30 Tema).');
      window.setTimeout(() => setChaptersStatus(''), 3500);
      return;
    }
    found.sort((a, b) => a.position - b.position);
    const deduped = found.filter((item, index) =>
      index === 0 || Math.abs(item.position - found[index - 1].position) >= 0.25,
    );
    if (deduped.length > 0) {
      pushCutsHistory(customCuts);
    }
    setMode('custom');
    if (deduped.length > 0) {
      setCustomCuts(deduped.map((item) => ({
        id: createPointId(),
        value: formatClock(item.position),
        position: item.position,
      })));
    }
    // L'etichetta di un timestamp descrive il segmento che INIZIA lì:
    // boundaries[k] è l'inizio del segmento k+1 (segmenti numerati da 1).
    setSegmentNames((previous) => {
      const next = { ...previous };
      if (zeroLabels.length > 0) {
        next[1] = zeroLabels[0];
      }
      const boundaries = [0, ...deduped.map((item) => item.position), duration];
      deduped.forEach((item) => {
        if (!item.label) {
          return;
        }
        const boundaryIndex = boundaries.findIndex((boundary) => Math.abs(boundary - item.position) < 0.001);
        if (boundaryIndex > 0) {
          next[boundaryIndex + 1] = item.label;
        }
      });
      return next;
    });
    setTimestampDraft('');
    setChaptersStatus(
      deduped.length > 0
        ? `Importati ${deduped.length} tagli dalla scaletta.`
        : 'Nome prima parte impostato da 00:00.',
    );
    window.setTimeout(() => setChaptersStatus(''), 3500);
  }

  function handleCreateCutsFromBookmarks() {
    if (bookmarks.length === 0 || !audioFile?.duration) {
      return;
    }
    const duration = audioFile.duration;
    const positions = [...new Set(
      bookmarks
        .map((bookmark) => bookmark.position)
        .filter((position) => Number.isFinite(position) && position > 0.24 && position < duration - 0.24),
    )].sort((a, b) => a - b);
    if (positions.length === 0) {
      return;
    }
    pushCutsHistory(customCuts);
    setMode('custom');
    setCustomCuts(positions.map((position) => ({
      id: createPointId(),
      value: formatClock(position),
      position,
    })));
  }

  function handleExportProjectJson() {
    if (!audioFile) {
      return;
    }
    const payload = {
      app: 'audio-cutter',
      version: 1,
      exportedAt: new Date().toISOString(),
      audioName: audioFile.name,
      baseName: effectiveBaseName,
      mode,
      equalParts,
      customCuts: customCuts.map((cut) => ({ value: cut.value, position: cut.position })),
      bookmarks: bookmarks.map((bookmark) => ({ position: bookmark.position, note: bookmark.note ?? '' })),
      segmentNames,
      exportFormat,
      exportBitrate,
      fadeSeconds,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    downloadBlob(blob, `${sanitizeFileName(effectiveBaseName)} - progetto.json`);
    setProjectJsonStatus('Progetto esportato in JSON.');
    window.setTimeout(() => setProjectJsonStatus(''), 3000);
  }

  async function handleImportProjectJson(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) {
      return;
    }
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object') {
        throw new Error('JSON non valido.');
      }
      if (Array.isArray(data.customCuts)) {
        pushCutsHistory(customCuts);
        setMode(data.mode === 'equal' ? 'equal' : 'custom');
        setCustomCuts(data.customCuts
          .filter((cut) => cut && (typeof cut.value === 'string' || typeof cut.position === 'number'))
          .map((cut) => {
            const position = typeof cut.position === 'number' ? cut.position : parseTimeInput(cut.value ?? '');
            return {
              id: createPointId(),
              value: typeof cut.value === 'string' ? cut.value : formatClock(position ?? 0),
              position: Number.isFinite(position) ? position : null,
            };
          }));
      }
      if (typeof data.equalParts === 'number' && data.equalParts >= 2) {
        setEqualParts(Math.min(48, Math.floor(data.equalParts)));
      }
      if (Array.isArray(data.bookmarks)) {
        setBookmarks(data.bookmarks
          .filter((bookmark) => bookmark && Number.isFinite(bookmark.position))
          .map((bookmark) => ({ id: createPointId(), position: bookmark.position, note: String(bookmark.note ?? '') }))
          .sort((a, b) => a.position - b.position));
      }
      if (data.segmentNames && typeof data.segmentNames === 'object') {
        setSegmentNames(data.segmentNames);
      }
      if (typeof data.exportFormat === 'string') {
        setExportFormat(getExportFormat(data.exportFormat).id);
      }
      if (typeof data.exportBitrate === 'number') {
        setExportBitrate(data.exportBitrate);
      }
      if (typeof data.fadeSeconds === 'number') {
        setFadeSeconds(Math.min(2, Math.max(0, data.fadeSeconds)));
      }
      setProjectJsonStatus('Progetto JSON importato (applica allo stesso audio).');
    } catch (error) {
      console.error(error);
      setProjectJsonStatus('Import non riuscito: file JSON non valido.');
    }
    window.setTimeout(() => setProjectJsonStatus(''), 3500);
  }

  async function processLoopExport() {
    if (!audioFile || !loopRegion || loopRegion.end <= loopRegion.start + 0.24 || isBusyRef.current) {
      setErrorText('Imposta prima un loop A-B di almeno 0,25 secondi.');
      return;
    }
    const format = getExportFormat(effectiveFormatId);
    const region = { ...loopRegion };
    const selectionSeconds = region.end - region.start;
    const virtualName = `loop-${Date.now()}${format.extension}`;
    const copy = effectiveFastCopy && canFastCopy({
      formatId: format.id,
      sourceExtension: audioFile.extension,
      detectedContainer: audioFile.detectedContainer ?? null,
    });
    setStatusText(`Esporto la selezione ${formatClock(region.start)} → ${formatClock(region.end)}…`);
    try {
      const blob = await runEngineTask(
        { kind: 'loop', title: `Esporto la selezione A-B (${formatClock(selectionSeconds)})`, durationSeconds: selectionSeconds },
        async ({ ffmpeg, inputPath, onProgress }) => {
          try {
            const runLoopAttempt = async (useFastCopy) => {
              const args = buildExportArgs({
                segment: { start: region.start, duration: selectionSeconds },
                inputName: inputPath,
                outputName: virtualName,
                formatId: format.id,
                bitrateKbps: exportBitrate,
                fastCopy: useFastCopy,
                // Micro-fade anti-click sui confini A-B (20ms, inudibile come dissolvenza).
                fadeSeconds: useFastCopy ? 0 : 0.02,
              });
              assertOutputBudget(useFastCopy ? audioFile.size * selectionSeconds / audioFile.duration : estimateExportBytes({ durationSeconds: selectionSeconds, bitrateKbps: exportBitrate, formatId: format.id }));
              return runFfmpeg(ffmpeg, args, { durationSeconds: selectionSeconds, onProgress, maxOutputBytes: outputMemoryPolicy().segmentBytes });
            };
            let result = await runLoopAttempt(copy);
            if (result.exitCode !== 0 && copy && isFastCopyIncompatibleError(result.tailText)) {
              console.warn('[ffmpeg] fastCopy selezione non compatibile, passo alla conversione:', result.tailText);
              await safeDelete(ffmpeg, virtualName);
              setStatusText(`Il file non supporta il taglio rapido: converto la selezione in ${format.label}…`);
              result = await runLoopAttempt(false);
            }
            if (result.exitCode !== 0) {
              if (result.tailText) {
                console.warn('[ffmpeg] export selezione fallito:', result.tailText);
              }
              throw new Error(describeFfmpegFailure(result.tailText) || 'Export selezione non riuscito.');
            }
            const data = await readAudioOutput(ffmpeg, virtualName);
            return new Blob([data], { type: format.mime });
          } finally {
            await safeDelete(ffmpeg, virtualName);
          }
        },
      );
      downloadBlob(blob, `${sanitizeFileName(effectiveBaseName)} - selezione${format.extension}`);
      setStatusText(`Selezione esportata (${formatBytes(blob.size)}).`);
      flashDone('Selezione A-B scaricata', formatBytes(blob.size));
    } catch (error) {
      if (error?.cancelled) {
        setStatusText('Export della selezione annullato.');
        return;
      }
      console.error(error);
      setErrorText(failureMessage(error, 'Export selezione non riuscito.'));
    }
  }

  async function processAndDownload() {
    if (isBusyRef.current || waveformDecodePendingRef.current) {
      return;
    }
    if (!audioFile || plan.error || plan.segments.length < 2) {
      setErrorText(plan.error || 'Definisci almeno due parti prima di esportare.');
      return;
    }

    const format = getExportFormat(effectiveFormatId);
    const outputExtension = format.extension;
    // Copia senza ricodifica solo se il container lo permette DAVVERO (evita MP3 in .m4a corrotti).
    const jobFastCopy = effectiveFastCopy && canFastCopy({
      formatId: format.id,
      sourceExtension: audioFile.extension,
      detectedContainer: audioFile.detectedContainer ?? null,
    });

    setErrorText('');
    for (const url of lastResultUrlsRef.current) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    lastResultUrlsRef.current = [];
    setLastResult(null);
    setFailedExportIndex(null);
    setResumeNotice('');
    clearPreview();
    waveformRef.current?.pause?.();

    // Snapshot del job. Il flag sync chiude la race con analyzeFile (che controlla il ref).
    isBusyRef.current = true;
    const jobAudio = audioFileRef.current ?? audioFile;
    const jobSegments = plan.segments.map((segment) => ({ ...segment }));
    const jobBaseName = effectiveBaseName;
    const jobFormatId = format.id;
    const jobBitrate = exportBitrate;
    const jobFade = jobFastCopy ? 0 : fadeSeconds;
    const speedKey = exportSpeedKey({ fastCopy: jobFastCopy, formatId: jobFormatId });
    const modeLabel = jobFastCopy
      ? `${format.label} · qualità originale`
      : `${format.label}${format.bitrates.length ? ` ${jobBitrate}k` : ''}`;
    const jobNames = jobSegments.map((segment) => buildSegmentFileName(
      jobBaseName,
      segment.index,
      outputExtension,
      segmentNames[segment.index] ?? '',
    ));
    const totalSeconds = jobSegments.reduce((sum, segment) => sum + segment.duration, 0);
    const totalEstimate = jobFastCopy
      // In copia il peso è quello della sorgente, non del bitrate scelto.
      ? Math.round((jobAudio.size || 0) * (totalSeconds / Math.max(1, jobAudio.duration || totalSeconds)))
      : jobSegments.reduce(
        (sum, segment) => sum + estimateExportBytes({
          durationSeconds: segment.duration,
          bitrateKbps: jobBitrate,
          formatId: jobFormatId,
        }),
        0,
      );

    const capabilities = getExportCapabilities();
    const advice = adviseExportStrategy({
      fileSizeBytes: jobAudio.size ?? 0,
      totalEstimateBytes: totalEstimate,
      segmentCount: jobSegments.length,
      capabilities,
      preference: exportDest,
    });
    // Su iPhone/iPad i download multipli sono bloccati (1 per gesto): un unico ZIP.
    // Su Android oltre 2 parti i download in sequenza vengono bloccati dopo il
    // primo: unico ZIP anche lì. Su Android con «Salva file» la cartella
    // diventa ZIP su disco (vedi resolveExportModeForDevice).
    const deviceMode = resolveExportModeForDevice(advice.mode, globalThis, {
      preference: exportDest,
      segmentCount: jobSegments.length,
    });
    const destMode = deviceMode.mode;
    // Destinazione cambiata per il dispositivo: i motivi dell'advisor
    // descriverebbero l'altra (es. «Cartella su disco…»); vale la nota.
    const adviceReasons = destMode === advice.mode ? advice.reasons : [];
    setAdvisorNote([...adviceReasons, ...advice.warnings, ...(deviceMode.note ? [deviceMode.note] : [])].join(' '));
    // Trattiene i Blob per il re-download solo sotto soglia: sopra, solo metadati.
    // Su mobile la soglia è molto più bassa (i Blob trattengono RAM per l'intera sessione).
    const memoryBudget = outputMemoryPolicy();
    const retainBlobs = totalEstimate <= memoryBudget.retainBytes;
    try {
      for (const segment of jobSegments) {
        assertOutputBudget(jobFastCopy
          ? jobAudio.size * segment.duration / jobAudio.duration
          : estimateExportBytes({ durationSeconds: segment.duration, bitrateKbps: jobBitrate, formatId: jobFormatId }),
        globalThis, { totalBytes: totalEstimate, partCount: jobSegments.length });
      }
      if (destMode === 'zip-classic' && totalEstimate * 1.15 > memoryBudget.archiveBytes) {
        throw new Error(
          `ZIP troppo grande (~${formatBytes(totalEstimate)}): qui lo ZIP si crea in memoria e il massimo è ~${formatBytes(memoryBudget.archiveBytes / 1.15)}. `
          + 'Esporta una metà della registrazione alla volta (selezione) oppure converti in M4A/MP3 a bitrate più basso.',
        );
      }
    } catch (error) {
      isBusyRef.current = false;
      setErrorText(error.message);
      return;
    }

    // Avvia il keep-alive audio SINCRONAMENTE nel tocco dell'utente (prima
    // di showSaveFilePicker / DocumentsUI, che consumano l'attivazione e
    // portano temporaneamente Chrome in secondo piano su Android).
    background.startNow({ title: 'Preparo il taglio…', artist: `${jobSegments.length} parti da creare` });

    // Gli handle disco vanno chiesti NEL gesto utente, prima del lavoro pesante.
    let dirHandle = null;
    let zipFileHandle = null;
    try {
      if (destMode === 'folder') {
        if (typeof window.showDirectoryPicker !== 'function') {
          throw new Error('Scrittura su cartella non supportata da questo browser. Scegli un’altra destinazione.');
        }
        dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      } else if (destMode === 'zip-stream') {
        if (typeof window.showSaveFilePicker !== 'function') {
          throw new Error('Salvataggio diretto non supportato da questo browser. Scegli un’altra destinazione.');
        }
        zipFileHandle = await window.showSaveFilePicker({
          suggestedName: `${sanitizeFileName(jobBaseName)} - ${jobSegments.length} parti.zip`,
          types: [{ description: 'Archivio ZIP', accept: { 'application/zip': ['.zip'] } }],
        });
      }
    } catch (pickerError) {
      background.clearNow();
      isBusyRef.current = false;
      if (pickerError?.name === 'AbortError') {
        setStatusText(destMode === 'folder' ? 'Scelta cartella annullata.' : 'Salvataggio annullato.');
        return;
      }
      setErrorText(
        pickerError?.name === 'SecurityError' || pickerError?.name === 'NotAllowedError'
          ? 'Il browser ha bloccato la finestra di salvataggio: premi di nuovo «Taglia e scarica».'
          : pickerError?.message || 'Non riesco ad aprire la destinazione scelta.',
      );
      return;
    }

    // Se DocumentsUI aveva sospeso o bloccato il tono durante la scelta del file, riparte subito.
    background.startNow({ title: 'Preparo il motore…', artist: `${jobSegments.length} parti da creare` });

    const partStates = jobSegments.map(() => 'todo');
    const startedAt = Date.now();
    setIsBusy(true);
    setIsExporting(true);
    backgroundOutcomeRef.current = null;
    exportAbortRef.current = false;
    const ioAbort = new AbortController();
    exportIOAbortRef.current = ioAbort;
    setExportDetail({
      active: true,
      stage: 'engine',
      segIndex: 0,
      segCount: jobSegments.length,
      frac: 0,
      doneSeconds: 0,
      totalSeconds,
      speed: 0,
      etaMs: null,
      bytesDone: 0,
      parts: [...partStates],
      startedAt,
      modeLabel,
      destMode,
    });
    const destLabel = destMode === 'folder'
      ? 'nella cartella scelta'
      : destMode === 'zip-stream'
        ? 'in uno ZIP su disco'
        : destMode === 'zip-classic'
          ? 'in un unico ZIP'
          : 'come file singoli';
    setStatusText(`Creo ${jobSegments.length} parti in ${modeLabel} ${destLabel}…`);

    // Telefoni/tablet: ogni parte pronta viene salvata (ZIP) o segnata come
    // scaricata (file singoli). Se il sistema chiude la scheda in background o
    // il motore si ferma, «Taglia e scarica» riparte dalla prima parte mancante.
    // Desktop: nessun salvataggio, flusso invariato.
    const estimatedWorkSeconds = totalSeconds / expectedSpeed(speedKey).speed + jobSegments.length * 0.15;
    const persistMode = exportPersistenceMode({ mobile: touchUi, destMode, estimatedWorkSeconds });
    const jobStore = persistMode ? getExportJobStore() : null;
    const jobReady = persistMode
      ? (async () => {
        if (persistMode === 'blobs' && !(await hasStorageRoomFor(totalEstimate))) return null;
        return jobStore.begin({
          fingerprint: exportJobFingerprint({
            source: jobAudio,
            segments: jobSegments,
            formatId: jobFormatId,
            bitrateKbps: jobBitrate,
            fastCopy: jobFastCopy,
            fadeSeconds: jobFade,
            outputExtension,
          }),
          persist: persistMode,
          source: jobAudio,
          ui: {
            mode,
            equalParts,
            customCuts: customCuts.map((cut) => ({ value: cut.value, position: cut.position ?? null })),
            exportFormat,
            exportBitrate,
            fastCopy,
            fadeSeconds,
            segmentNames,
            baseNameOverride,
            cleaned: Boolean(appliedCleanup),
          },
          settings: { formatId: jobFormatId, bitrateKbps: jobBitrate, fastCopy: jobFastCopy, fadeSeconds: jobFade, outputExtension },
          names: jobNames,
          total: jobSegments.length,
          destMode,
        });
      })().catch(() => null)
      : Promise.resolve(null);
    pendingJobRef.current = null;
    let persistedJob = null;
    let savedPartCount = 0;

    const runPrefix = `segment-${Date.now()}`;
    let ffmpeg = null;
    const createdVirtualNames = [];
    let zipWriter = null;
    let zipWritable = null;
    let engineCrashed = false;
    let encodeAhead = null;

    const gate = createAbortGate();
    exportGateRef.current = gate;
    exportStageRef.current = 'engine';
    try {
      ffmpeg = await Promise.race([ensureEngineReady(), gate.promise]);
      if (exportAbortRef.current) {
        throw new Error('Export annullato.');
      }
      exportStageRef.current = 'segments';
      const inputPath = await ensureInputMounted(ffmpeg, jobAudio);
      if (exportAbortRef.current) throw new Error('Export annullato.');
      persistedJob = await Promise.race([jobReady, gate.promise]);
      if (exportAbortRef.current) throw new Error('Export annullato.');
      savedPartCount = completedParts(persistedJob).length;
      if (destMode === 'zip-stream') {
        zipWritable = await zipFileHandle.createWritable();
        zipWriter = await createZipStreamWriter(zipWritable, { signal: ioAbort.signal });
      } else if (destMode === 'zip-classic') {
        zipWriter = await createZipBlobWriter({ signal: ioAbort.signal });
      }
      const exportedParts = [];
      let retainedBytes = 0;
      writeCheckpoint({
        baseName: jobBaseName,
        formatId: jobFormatId,
        outputExtension,
        total: jobSegments.length,
        destMode,
        doneCount: 0,
        doneNames: [],
      });

      const workStartedAt = performance.now();
      let doneSeconds = 0;
      let workedSeconds = 0;
      let bytesDone = 0;
      let lastPublishAt = 0;
      const publish = (index, segFrac, segDuration, force = false) => {
        const now = performance.now();
        if (!force && now - lastPublishAt < 200) {
          return;
        }
        lastPublishAt = now;
        const processed = workedSeconds + segDuration * segFrac;
        const speed = speedFactor(processed, now - workStartedAt);
        const frac = combineSecondsProgress({ doneSeconds, segSeconds: segDuration, segFrac, totalSeconds });
        const remainingSeconds = Math.max(0, totalSeconds - doneSeconds - segDuration * segFrac);
        const etaMs = etaMsFromSpeed({ remainingSeconds, speed });
        setExportDetail((previous) => previous?.active
          ? {
            ...previous,
            stage: 'segments',
            segIndex: index,
            frac,
            doneSeconds,
            speed,
            etaMs,
            bytesDone,
            parts: [...partStates],
          }
          : previous);
      };

      let activeFastCopy = jobFastCopy;
      let activeSpeedKey = speedKey;
      let activeModeLabel = modeLabel;

      // Crea una parte su un motore. Sul principale: stessi passi ed errori di
      // sempre (motore da ricreare, parte fallita). Su un motore aggiuntivo
      // l'errore risale alla coda, che lo chiude e rifà la parte sul principale.
      const encodeSegment = async (lane, index, onProgress) => {
        const engine = lane.engine;
        // Motore aggiuntivo morto senza avvisi: si passa al principale presto.
        const callTimeoutMs = lane.main ? ENGINE_CALL_TIMEOUT_MS : HELPER_STALL_TIMEOUT_MS;
        const segment = jobSegments[index];
        const virtualName = buildVirtualSegmentName(runPrefix, index, outputExtension);

        const runAttempt = async (useFastCopy) => {
          const args = buildExportArgs({
            segment,
            inputName: lane.path,
            outputName: virtualName,
            formatId: format.id,
            bitrateKbps: jobBitrate,
            fastCopy: useFastCopy,
            fadeSeconds: useFastCopy ? 0 : jobFade,
          });

          // Motore mobile: dimensione prevista dell'uscita (un'allocazione sola
          // invece di decine). Nessun effetto sul motore desktop.
          try {
            await engineCall(engine, hintOutputBytes(
              engine,
              virtualName,
              useFastCopy
                ? jobAudio.size * segment.duration / Math.max(0.001, jobAudio.duration || segment.duration)
                : estimateExportBytes({ durationSeconds: segment.duration, bitrateKbps: jobBitrate, formatId: jobFormatId }),
              memoryBudget.segmentBytes,
            ), callTimeoutMs);
          } catch (hintError) {
            if (!hintError?.isTimeout) throw hintError;
            if (lane.main) engineCrashed = true;
            hintError.failedIndex = index;
            throw hintError;
          }

          // Avanzamento intra-segmento reale (secondi di output scritti da ffmpeg).
          if (lane.main && !createdVirtualNames.includes(virtualName)) {
            createdVirtualNames.push(virtualName);
          }
          try {
            return await runFfmpeg(engine, args, {
              durationSeconds: segment.duration,
              onProgress,
              maxOutputBytes: memoryBudget.segmentBytes,
              // Motore aggiuntivo fermo (worker morto senza avvisi): dopo 30 s
              // attivi senza avanzamento la parte passa al principale.
              stallTimeoutMs: lane.main ? undefined : HELPER_STALL_TIMEOUT_MS,
            });
          } catch (execError) {
            if (lane.main && !exportAbortRef.current) {
              // Il worker è morto (OOM, abort wasm): va ricreato al prossimo uso.
              engineCrashed = true;
            }
            const failed = new Error(
              exportAbortRef.current
                ? 'Export annullato.'
                : describeFfmpegFailure(execError?.message) || `Il motore si è fermato alla parte ${index + 1}. Riprova: riparte da capo in pochi secondi.`,
            );
            failed.failedIndex = index;
            throw failed;
          }
        };

        let result = await runAttempt(activeFastCopy);

        if (exportAbortRef.current) {
          throw new Error('Export annullato.');
        }

        // Se il taglio senza ricodifica è rifiutato dal muxer (es. M4A/MP2/WAV
        // rinominato .mp3 o codec incompatibile), passa automaticamente alla
        // conversione nel formato richiesto invece di interrompere l'export.
        if (result.exitCode !== 0 && activeFastCopy && isFastCopyIncompatibleError(result.tailText)) {
          console.warn('[ffmpeg] fastCopy non compatibile, passo alla conversione automatica:', result.tailText);
          await safeDelete(engine, virtualName);
          activeFastCopy = false;
          activeSpeedKey = exportSpeedKey({ fastCopy: false, formatId: jobFormatId });
          activeModeLabel = `${format.label}${format.bitrates.length ? ` ${jobBitrate}k` : ''}`;
          const fallbackTotal = jobSegments.reduce(
            (sum, seg) => sum + estimateExportBytes({ durationSeconds: seg.duration, bitrateKbps: jobBitrate, formatId: jobFormatId }),
            0,
          );
          for (let rem = index; rem < jobSegments.length; rem += 1) {
            assertOutputBudget(
              estimateExportBytes({ durationSeconds: jobSegments[rem].duration, bitrateKbps: jobBitrate, formatId: jobFormatId }),
              globalThis,
              { totalBytes: fallbackTotal, partCount: jobSegments.length },
            );
          }
          setStatusText(`Il file non supporta il taglio rapido: converto automaticamente in ${activeModeLabel}…`);
          setExportDetail((previous) => (previous?.active ? { ...previous, modeLabel: activeModeLabel } : previous));
          notify({
            kind: 'info',
            title: 'Passo alla conversione automatica',
            detail: `Il contenuto del file non permette la copia diretta: esporto in ${activeModeLabel}.`,
            duration: 6000,
          });
          result = await runAttempt(false);
          if (exportAbortRef.current) {
            throw new Error('Export annullato.');
          }
        }

        if (result.exitCode !== 0) {
          // Il segmento parziale resterebbe orfano nella FS: eliminalo subito.
          await safeDelete(engine, virtualName);
          if (result.tailText) {
            console.warn(`[ffmpeg] export parte ${index + 1} fallito (exit ${result.exitCode}):`, result.tailText);
            setTechnicalLog(result.tailText.split('\n').filter(Boolean).slice(-2).join(' · ').slice(0, 240));
          }
          const reason = describeFfmpegFailure(result.tailText);
          const failed = new Error(
            `Non sono riuscito a esportare la parte ${index + 1} in ${format.label}.${reason ? ` ${reason}` : ''}`,
          );
          failed.failedIndex = index;
          throw failed;
        }

        let data;
        try {
          data = await engineCall(engine, readAudioOutput(engine, virtualName), callTimeoutMs);
          // Libera SUBITO il segmento dalla memoria wasm: mai più di uno in RAM.
          await engineCall(engine, safeDelete(engine, virtualName), callTimeoutMs);
        } catch (readError) {
          if (readError?.isTimeout) {
            if (lane.main) engineCrashed = true;
            readError.failedIndex = index;
          }
          throw readError;
        }
        if (lane.main) {
          const at = createdVirtualNames.lastIndexOf(virtualName);
          if (at >= 0) createdVirtualNames.splice(at, 1);
        }
        return data;
      };
      const mainLane = { id: 'main', main: true, engine: ffmpeg, path: inputPath };

      // Android con 8 GB e 8 core: conversioni su due motori (vedi
      // lib/parallelExport.js). Le parti escono identiche; la consegna resta
      // in ordine e una alla volta. Ovunque altro: flusso sequenziale invariato.
      const plannedIndexes = jobSegments.map((_, index) => index).filter((index) => {
        const previousPart = persistedJob?.done?.[index];
        if (previousPart?.delivered && persistMode === 'delivery') return false;
        if (previousPart?.stored && persistMode === 'blobs' && zipWriter) return false;
        return true;
      });
      const engineCount = exportEngineCount({
        fastCopy: jobFastCopy,
        formatId: format.id,
        pendingParts: plannedIndexes.length,
        maxPartBytes: Math.max(0, ...plannedIndexes.map((index) => estimateExportBytes({
          durationSeconds: jobSegments[index].duration,
          bitrateKbps: jobBitrate,
          formatId: jobFormatId,
        }))),
        segmentBudgetBytes: memoryBudget.segmentBytes,
        destMode,
      });
      const inflightSeconds = new Map();
      let headIndex = 0;
      const publishParallel = (force = false) => {
        let extra = 0;
        for (const seconds of inflightSeconds.values()) extra += seconds;
        publish(headIndex, 1, extra, force);
      };
      if (engineCount > 1) {
        encodeAhead = createEncodeAhead({
          plan: plannedIndexes,
          encode: (lane, index) => encodeSegment(lane, index, (frac) => {
            inflightSeconds.set(index, (frac ?? 0) * jobSegments[index].duration);
            publishParallel();
          }),
          isAborted: () => exportAbortRef.current,
          onStart: (index) => {
            partStates[index] = 'active';
            inflightSeconds.set(index, 0);
          },
        });
        encodeAhead.addLane(mainLane);
        // Il secondo motore si prepara mentre il principale lavora già: se non
        // arriva (memoria, cache), si prosegue con uno solo.
        const queue = encodeAhead;
        (async () => {
          const helper = await createHelperEngine();
          if (!helper) return;
          exportHelpersRef.current.add(helper);
          const drop = () => {
            exportHelpersRef.current.delete(helper);
            try {
              helper.terminate();
            } catch {
              // già chiuso
            }
          };
          const stillCurrent = () => !exportAbortRef.current && exportGateRef.current === gate;
          if (!stillCurrent()) {
            drop();
            return;
          }
          mountSequence += 1;
          const mounted = await mountAudioInput(helper, jobAudio, mountSequence).catch(() => null);
          // Mai una copia integrale del file in un secondo motore.
          if (!mounted || mounted.memfs || !stillCurrent()) {
            drop();
            return;
          }
          queue.addLane({ id: 'helper', main: false, engine: helper, path: mounted.path, kill: drop });
        })().catch(() => {});
      }

      for (let index = 0; index < jobSegments.length; index += 1) {
        if (exportAbortRef.current) {
          throw new Error('Export annullato.');
        }
        const segment = jobSegments[index];
        const downloadName = jobNames[index];
        partStates[index] = 'active';
        if (encodeAhead) {
          headIndex = index;
          publishParallel(true);
        } else {
          publish(index, 0, segment.duration, true);
        }

        // Modalità cartella + ripresa: salta i file già presenti e validi.
        if (destMode === 'folder' && skipExisting) {
          try {
            const existingHandle = await dirHandle.getFileHandle(downloadName);
            const existingFile = await existingHandle.getFile();
            if (existingFile.size > 0) {
              exportedParts.push({
                name: downloadName,
                size: existingFile.size,
                duration: segment.duration,
                skipped: true,
              });
              partStates[index] = 'skipped';
              doneSeconds += segment.duration;
              publish(index, 0, 0, true);
              await yieldToUI();
              continue;
            }
          } catch {
            // file assente: si esporta normalmente
          }
        }

        // Ripresa (telefoni/tablet): parte già scaricata in un tentativo
        // precedente → non si riscarica; parte salvata → entra nello ZIP
        // senza passare dal motore.
        const previousPart = persistedJob?.done?.[index];
        if (previousPart?.delivered && persistMode === 'delivery') {
          exportedParts.push({ name: downloadName, size: previousPart.size || 0, duration: segment.duration, skipped: true });
          partStates[index] = 'skipped';
          doneSeconds += segment.duration;
          publish(index, 0, 0, true);
          await yieldToUI();
          continue;
        }
        if (previousPart?.stored && persistMode === 'blobs' && zipWriter) {
          const savedBlob = await jobStore.loadPart(persistedJob.id, index);
          if (exportAbortRef.current) throw new Error('Export annullato.');
          if (savedBlob && !(destMode === 'zip-classic' && bytesDone + savedBlob.size > memoryBudget.archiveBytes)) {
            await zipWriter.add(downloadName, savedBlob);
            exportedParts.push({ name: downloadName, size: savedBlob.size, duration: segment.duration, skipped: true });
            bytesDone += savedBlob.size;
            partStates[index] = 'skipped';
            doneSeconds += segment.duration;
            publish(index, 0, 0, true);
            await yieldToUI();
            continue;
          }
        }

        // Android capaci: la parte può essere già pronta (preparata dal secondo
        // motore mentre si consegnava la precedente). Altrimenti flusso di sempre.
        let outputData = encodeAhead
          ? await encodeAhead.take(index)
          : await encodeSegment(mainLane, index, (frac) => publish(index, frac ?? 0, segment.duration));
        const outputBytes = outputData.length;

        if (exportAbortRef.current) throw new Error('Export annullato.');
        if (destMode === 'zip-classic' && bytesDone + outputBytes > memoryBudget.archiveBytes) {
          throw new Error('Il risultato supera il budget dello ZIP in memoria. Usa cartella/ZIP su disco o riduci la durata/il bitrate.');
        }
        if (destMode === 'folder') {
          const fileHandle = await dirHandle.getFileHandle(downloadName, { create: true });
          // Scrittura diretta dei byte: niente Blob intermedio da ~1 segmento.
          await writeBlobToFileHandle(fileHandle, outputData, { signal: ioAbort.signal });
          exportedParts.push({ name: downloadName, size: outputBytes, duration: segment.duration });
        } else if ((destMode === 'zip-stream' || destMode === 'zip-classic') && persistMode === 'blobs' && persistedJob) {
          // Una sola copia viva: i byte diventano il Blob salvato e lo ZIP lo
          // legge a blocchi da lì.
          let partBlob = new Blob([outputData], { type: format.mime });
          outputData = null;
          const saved = await jobStore.savePart(persistedJob.id, index, {
            blob: partBlob,
            name: downloadName,
            size: outputBytes,
            duration: segment.duration,
          });
          if (saved) savedPartCount += 1;
          else persistedJob = null;
          if (exportAbortRef.current) throw new Error('Export annullato.');
          await zipWriter.add(downloadName, partBlob);
          partBlob = null;
          exportedParts.push({ name: downloadName, size: outputBytes, duration: segment.duration });
        } else if (destMode === 'zip-stream' || destMode === 'zip-classic') {
          await zipWriter.add(downloadName, outputData);
          exportedParts.push({ name: downloadName, size: outputBytes, duration: segment.duration });
        } else {
          const blob = new Blob([outputData], { type: format.mime });
          let url = null;
          if (retainBlobs && retainedBytes + blob.size <= memoryBudget.retainBytes) {
            retainedBytes += blob.size;
            url = URL.createObjectURL(blob);
            lastResultUrlsRef.current.push(url);
          }
          exportedParts.push({
            name: downloadName,
            size: blob.size,
            duration: segment.duration,
            ...(url ? { url, blob } : {}),
          });
          downloadBlob(blob, downloadName);
          if (persistMode === 'delivery' && persistedJob) {
            const saved = await jobStore.savePart(persistedJob.id, index, {
              name: downloadName,
              size: outputBytes,
              duration: segment.duration,
              delivered: true,
            });
            if (saved) savedPartCount += 1;
            else persistedJob = null;
          }
        }

        bytesDone += outputBytes;
        outputData = null;
        inflightSeconds.delete(index);
        doneSeconds += segment.duration;
        workedSeconds += segment.duration;
        partStates[index] = 'done';
        if (encodeAhead) {
          headIndex = Math.min(index + 1, jobSegments.length - 1);
          publishParallel(true);
        } else {
          publish(Math.min(index + 1, jobSegments.length - 1), 0, 0, true);
        }
        await yieldToUI();
        writeCheckpoint({
          baseName: jobBaseName,
          formatId: jobFormatId,
          outputExtension,
          total: jobSegments.length,
          destMode,
          doneCount: exportedParts.length,
          doneNames: exportedParts.map((part) => part.name).slice(-200),
        });
      }

      if (exportAbortRef.current) throw new Error('Export annullato.');
      const workMs = performance.now() - workStartedAt;
      const parallelUsed = Boolean(encodeAhead?.usedParallel());
      // La velocità imparata resta quella di un motore: stime prudenti anche
      // quando il secondo motore non c'è (una sola parte, poca memoria).
      if (workedSeconds > 0 && !parallelUsed) {
        rememberSpeed(activeSpeedKey, speedFactor(workedSeconds, workMs));
      }

      let zipUrl = null;
      let zipName = '';
      if (destMode === 'zip-stream' || destMode === 'zip-classic') {
        setExportDetail((previous) => previous?.active
          ? {
            ...previous,
            stage: 'finalizing',
            frac: 1,
            parts: [...partStates],
            finalizingLabel: destMode === 'zip-stream' ? 'Chiudo lo ZIP su disco…' : 'Creo lo ZIP da scaricare…',
          }
          : previous);
      }
      if (destMode === 'zip-stream') {
        await zipWriter.close();
        zipWriter = null;
        zipName = `${sanitizeFileName(jobBaseName)} - ${exportedParts.length} parti.zip`;
      } else if (destMode === 'zip-classic') {
        const zipBlob = await zipWriter.close();
        zipWriter = null;
        zipName = `${sanitizeFileName(jobBaseName)} - ${exportedParts.length} parti.zip`;
        // Su tablet/telefono il download automatico parte senza gesto utente
        // (dopo minuti di taglio) e Safari/Chrome possono bloccarlo in
        // silenzio: l'URL va tenuto SEMPRE, così «Riscarica ZIP» (tocco vero)
        // resta disponibile anche per ZIP grandi. L'ObjectURL non copia i
        // byte: trattiene solo il riferimento al Blob già creato.
        if (zipBlob.size <= memoryBudget.retainBytes || isMobileDevice()) {
          zipUrl = URL.createObjectURL(zipBlob);
          lastResultUrlsRef.current.push(zipUrl);
        }
        downloadBlob(zipBlob, zipName);
      }

      if (exportAbortRef.current) throw new Error('Export annullato.');
      clearCheckpoint();
      // Export completo: le parti salvate per la ripresa non servono più.
      if (persistMode) jobStore.discard();
      const elapsedLabel = formatDurationShort((Date.now() - startedAt) / 1000);
      setLastResult({
        archiveName: destMode === 'folder'
          ? `Cartella: ${exportedParts.length} parti scritte su disco`
          : destMode === 'zip-stream'
            ? `ZIP su disco: ${exportedParts.length} parti`
            : destMode === 'zip-classic'
              ? `ZIP pronto: ${exportedParts.length} parti in ${format.label}`
              : `${exportedParts.length} file ${format.label} scaricati`,
        parts: exportedParts,
        zipUrl,
        zipName,
        destMode,
        retainBlobs,
        elapsedLabel,
      });
      setStatusText(
        (destMode === 'folder'
          ? `Fatto in ${elapsedLabel}. ${exportedParts.length} parti scritte nella cartella scelta.`
          : destMode === 'zip-stream'
            ? `Fatto in ${elapsedLabel}. ZIP scritto su disco con ${exportedParts.length} parti.`
            : destMode === 'zip-classic'
              ? `Fatto in ${elapsedLabel}. ZIP scaricato con ${exportedParts.length} parti.${zipUrl ? ' Se il download non è partito, usa «Riscarica ZIP».' : ''}`
              : `Fatto in ${elapsedLabel}. Ho scaricato ogni parte come file ${format.label} già rinominato.${retainBlobs ? '' : ' (Re-download disattivato per risparmiare memoria.)'}${touchUi && retainBlobs && exportedParts.length > 1 ? ' Se nei Download manca qualche parte (il browser può bloccare i download multipli), riscaricala dai pulsanti «Scarica» qui sotto.' : ''}`),
      );
      flashDone(
        `Fatto in ${elapsedLabel}: ${exportedParts.length} parti ${destMode === 'folder' ? 'nella cartella' : destMode === 'singles' ? 'scaricate' : 'nello ZIP'}`,
        `${format.label}${activeFastCopy ? ' · qualità originale' : ''} · ${formatBytes(exportedParts.reduce((sum, part) => sum + (part.size || 0), 0))}`,
      );
      backgroundOutcomeRef.current = {
        title: `Taglio completato in ${elapsedLabel}`,
        artist: `${exportedParts.length} parti pronte · apri Audio Cutter`,
      };
      setTechnicalLog(
        `Export ${format.id} ${activeFastCopy ? 'senza ricodifica' : format.bitrates.length ? `${jobBitrate}k` : 'lossless'}${!activeFastCopy && jobFade ? ` fade ${jobFade}s` : ''} via ${destMode}${parallelUsed ? ' con 2 motori' : ''}: ${exportedParts.length} file, ${formatSpeedFactor(speedFactor(workedSeconds, workMs)) ?? '—'} tempo reale.`,
      );
    } catch (error) {
      console.error(error);
      const cancelled = exportAbortRef.current || error?.message === 'Export annullato.';
      backgroundOutcomeRef.current = cancelled
        ? { title: 'Export annullato', artist: 'Audio Cutter' }
        : { title: 'Taglio interrotto', artist: 'Apri Audio Cutter per riprendere' };
      for (const url of lastResultUrlsRef.current) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      lastResultUrlsRef.current = [];
      // Errore o annullo già mostrati: niente falso "export interrotto" al
      // prossimo avvio. Resta solo in modalità cartella, dove serve a riprendere.
      if (destMode !== 'folder') {
        clearCheckpoint();
      }
      if (cancelled) {
        // Annullo esplicito: niente parti tenute da parte a sua insaputa.
        if (persistMode) jobReady.then(() => jobStore.discard());
        setErrorText('');
        setFailedExportIndex(null);
        setStatusText('Export annullato. Puoi rilanciarlo quando vuoi.');
      } else {
        if (Number.isInteger(error?.failedIndex)) {
          setFailedExportIndex(error.failedIndex);
        }
        // Parti pronte salvate: il prossimo tentativo non le rifà.
        const keptNote = persistedJob && savedPartCount > 0
          ? ` ${savedPartCount === 1 ? 'La parte già pronta resta salvata' : `Le ${savedPartCount} parti già pronte restano salvate`}: premi di nuovo «Taglia e scarica» per creare solo quelle mancanti.`
          : '';
        setErrorText(`${failureMessage(error, 'Non sono riuscito a esportare le parti.')}${keptNote}`);
        setStatusText('Esportazione non completata.');
      }
    } finally {
      // Su errore/annullo lo stream ZIP va chiuso o interrotto, altrimenti
      // il file parziale resta bloccato su disco.
      if (zipWriter) {
        try {
          await zipWriter.abort?.();
        } catch {
          // ignore: il file parziale resta eliminabile dall'utente
        }
        zipWriter = null;
      } else if (zipWritable) {
        // createZipStreamWriter ha fallito dopo createWritable: sblocca il file.
        try {
          await zipWritable.abort();
        } catch {
          // ignore
        }
      }
      // Coda parallela: niente nuovo lavoro; i motori aggiuntivi si chiudono.
      // Se il principale stava ancora preparando una parte (errore altrove),
      // lo si ricrea al prossimo uso invece di lasciargli un lavoro orfano.
      if (encodeAhead) {
        if (encodeAhead.mainBusy()) engineCrashed = true;
        encodeAhead.dispose();
        encodeAhead = null;
      }
      terminateExportHelpers();
      if (ffmpeg && !engineCrashed && !exportAbortRef.current) {
        for (const virtualName of createdVirtualNames) {
          await safeDelete(ffmpeg, virtualName);
        }
      }
      if (engineCrashed) {
        resetAfterAbort();
        mountRef.current = { ffmpeg: null, blob: null, dir: '', path: '', memfs: false };
      }

      exportAbortRef.current = false;
      exportGateRef.current = null;
      exportIOAbortRef.current = null;
      exportStageRef.current = '';
      setExportDetail(null);
      isBusyRef.current = false;
      setIsBusy(false);
      setIsExporting(false);
    }
  }

  const canExport = Boolean(audioFile) && !plan.error && plan.segments.length >= 2 && !isBusy && !waveformDecodePending;
  const activeStep = !audioFile ? 0 : (plan.error || plan.segments.length < 2 ? 1 : (!lastResult ? 2 : 3));
  const effectiveFormat = getExportFormat(effectiveFormatId);
  const formatBadge = effectiveFastCopy ? `${effectiveFormat.label} originale` : effectiveFormat.label;
  const helperChips = ['Nessun upload', 'Gratis, senza account', 'Qualità originale'];
  // A schermo vuoto la barra di stato ripeteva il riquadro: compare solo quando dice qualcosa.
  const showStatusStrip = Boolean(audioFile) || Boolean(loadJob?.active) || isBusy
    || engineInfo.phase === 'downloading' || engineInfo.phase === 'compiling' || engineInfo.phase === 'error';

  // Stima PRIMA dell'export: secondi di audio / velocità (misurata su questo
  // dispositivo dopo il primo export, prudente prima) + motore se manca.
  const exportEstimate = useMemo(() => {
    if (!audioFile || plan.segments.length < 2) {
      return null;
    }
    const totalSeconds = plan.segments.reduce((sum, segment) => sum + segment.duration, 0);
    const { speed, measured } = expectedSpeed(exportSpeedKey({ fastCopy: effectiveFastCopy, formatId: effectiveFormatId }));
    const workSeconds = totalSeconds / speed + plan.segments.length * 0.15;
    const engineMissing = engineInfo.phase !== 'ready';
    // Spazi non separabili: «~8 s» non va a capo lasciando la «s» da sola.
    const label = workSeconds < 8 ? 'pochi secondi' : `~${formatDurationShort(workSeconds).replace(/ /g, '\u00a0')}`;
    return {
      workSeconds,
      measured,
      engineMissing,
      label,
      text: `${measured ? 'Tempo stimato' : 'Stima'}: ${label}${engineMissing
        ? (engineInfo.cached ? ' + avvio motore (pochi secondi)' : ' + download motore (solo la prima volta)')
        : ''}`,
    };
  }, [audioFile, plan.segments, effectiveFastCopy, effectiveFormatId, engineInfo.phase, engineInfo.cached]);

  // Una sola "attività in corso" alla volta nel dock fisso, con priorità:
  // export > operazioni del motore > caricamento bloccante.
  const activity = (() => {
    if (exportDetail?.active) {
      const engine = exportDetail.stage === 'engine' && engineInfo.phase !== 'ready' ? describeEngine(engineInfo) : null;
      const speed = formatSpeedFactor(exportDetail.speed);
      const eta = exportDetail.etaMs !== null && exportDetail.etaMs !== undefined
        ? formatDurationShort(exportDetail.etaMs / 1000)
        : null;
      const partNumber = Math.min(exportDetail.segIndex + 1, exportDetail.segCount);
      return {
        title: engine
          ? engine.title
          : exportDetail.stage === 'finalizing'
            ? (exportDetail.finalizingLabel || 'Finalizzo lo ZIP…')
            : `Taglio ${exportDetail.segCount} parti · ${exportDetail.modeLabel}`,
        detail: engine
          ? engine.detail
          : exportDetail.stage === 'finalizing'
            ? `${exportDetail.segCount} parti pronte`
            : [`Parte ${partNumber} di ${exportDetail.segCount}`, speed ? `${speed} tempo reale` : null, eta ? `restano ~${eta}` : null]
              .filter(Boolean).join(' · '),
        frac: engine ? engine.frac : exportDetail.stage === 'finalizing' ? null : exportDetail.frac,
        startedAt: exportDetail.startedAt,
        onCancel: handleCancelExport,
        cancelLabel: 'Annulla export',
        hint: 'puoi cambiare scheda, tienila aperta',
      };
    }
    if (task) {
      // Motore già pronto: la fase "engine" dura un attimo, mostra il compito vero.
      const engine = task.stage === 'engine' && engineInfo.phase !== 'ready' ? describeEngine(engineInfo) : null;
      const speed = formatSpeedFactor(task.speed);
      const eta = task.etaMs !== null && task.etaMs !== undefined ? formatDurationShort(task.etaMs / 1000) : null;
      return {
        title: engine ? engine.title : task.title,
        detail: engine
          ? engine.detail
          : task.detail || [
            Number.isFinite(task.processedSeconds) ? `${formatClock(task.processedSeconds)} elaborati` : 'Avvio…',
            speed ? `${speed} tempo reale` : null,
            eta ? `restano ~${eta}` : null,
          ].filter(Boolean).join(' · '),
        frac: engine ? engine.frac : task.frac,
        startedAt: task.startedAt,
        onCancel: task.cancellable === false ? null : handleCancelTask,
        hint: task.hint,
      };
    }
    // Il caricamento rapido (metadati, < 1 s) resta nella barra in linea: il dock
    // compare solo per le fasi lunghe (motore, analisi) dei formati non letti dal browser.
    if (loadJob?.active && (loadJob.stage === 'engine' || loadJob.stage === 'analysis')) {
      const engine = loadJob.stage === 'engine' ? describeEngine(engineInfo) : null;
      return {
        title: engine ? engine.title : loadJob.stage === 'analysis' ? 'Analizzo il file' : `Apro ${loadJob.fileName}`,
        detail: engine ? engine.detail : loadJob.fileName,
        frac: engine ? engine.frac : null,
        startedAt: loadJob.startedAt,
        onCancel: handleCancelAnalysis,
      };
    }
    return null;
  })();

  // La barra fissa sparisce quando il pulsante vero è già sullo schermo: mai due "Taglia e scarica" visibili.
  // La barra flottante compare solo quando il pannello «Scarica» è fuori
  // schermo: mentre è a vista finirebbe sopra le sue parti e il suo pulsante.
  const showStickyCta = Boolean(audioFile) && canExport && !isExporting && !activity
    && !exportButtonInView && !summaryInView;
  const deviceLoadLimit = mobileLoadLimitBytes();

  return (
    <div className={`shell${showStickyCta || activity ? ' shell-has-cta' : ''}`}>
      <div className="aurora aurora-left" />
      <div className="aurora aurora-right" />

      {swWaiting ? (
        <div className="update-banner" role="status">
          <strong>Nuova versione disponibile.</strong>
          <span>Ricarica per aggiornarla (fallo a lavoro finito).</span>
          <button
            type="button"
            className="mini-button"
            onClick={() => {
              window.dispatchEvent(new CustomEvent('app-sw-skip'));
              setSwWaiting(false);
            }}
          >
            Ricarica ora
          </button>
        </div>
      ) : null}

      <header className={`topbar${audioFile ? ' topbar-compact' : ''}`}>
        <div>
          <p className="eyebrow">Per lezioni e registrazioni lunghe</p>
          <h1>
            Taglia una volta,
            <span> scarica tutto subito.</span>
          </h1>
        </div>
        <p className="lead">
          Carichi un audio una sola volta, scegli il taglio e scarichi tutte le parti
          già rinominate come <strong>parte 1</strong>, <strong>parte 2</strong>,{' '}
          <strong>parte 3</strong>.
        </p>
      </header>

      <main className="workspace">
        <section className="stage">
          {!audioFile ? (
            <div className="pill-group">
              {helperChips.map((chip) => (
                <span className="pill" key={chip}>
                  {chip}
                </span>
              ))}
            </div>
          ) : null}

          <div className="capture-switcher" role="toolbar" aria-label="Sorgente audio">
            <button
              type="button"
              className={activeCapture === 'none' ? 'capture-tab capture-tab-active' : 'capture-tab'}
              onClick={() => {
                if (isRecorderBusy && !window.confirm('Registrazione in corso: abbandonarla e cambiare scheda?')) {
                  return;
                }
                setActiveCapture('none');
              }}
              disabled={isBusy}
              title={isRecorderBusy ? 'Ferma la registrazione prima di cambiare scheda' : undefined}
            >
              Carica file
            </button>
            <button
              type="button"
              className={activeCapture === 'recorder' ? 'capture-tab capture-tab-active' : 'capture-tab'}
              onClick={() => {
                if (activeCapture === 'recorder') {
                  if (isRecorderBusy && !window.confirm('Registrazione in corso: abbandonarla e chiudere?')) {
                    return;
                  }
                  setActiveCapture('none');
                  return;
                }
                setActiveCapture('recorder');
              }}
              disabled={isBusy}
            >
              Registra{isRecorderBusy ? ' ●' : ''}
            </button>
            <button
              type="button"
              className={activeCapture === 'library' ? 'capture-tab capture-tab-active' : 'capture-tab'}
              onClick={() => {
                if (isRecorderBusy && !window.confirm('Registrazione in corso: abbandonarla e aprire i progetti?')) {
                  return;
                }
                setActiveCapture(activeCapture === 'library' ? 'none' : 'library');
              }}
              disabled={isBusy}
              title={isRecorderBusy ? 'Ferma la registrazione prima di cambiare scheda' : undefined}
            >
              Progetti salvati
            </button>
          </div>

          {activeCapture === 'recorder' ? (
            <Recorder
              onRecorded={handleRecordedFile}
              disabled={isBusy}
              onClose={() => {
                if (isRecorderBusy && !window.confirm('Registrazione in corso: abbandonarla e chiudere?')) {
                  return;
                }
                setActiveCapture('none');
              }}
              onRecordingChange={handleRecordingChange}
            />
          ) : null}

          {activeCapture === 'library' ? (
            <>
                <ProjectLibrary
                projects={projects}
                currentProjectId={currentProjectId}
                onOpen={handleOpenProject}
                onDelete={handleDeleteProject}
                onRename={handleRenameProject}
                onDuplicate={handleDuplicateProject}
                onClose={() => setActiveCapture('none')}
                onRefresh={refreshProjects}
                isLoading={projectsLoading}
                disabled={isBusy}
              />
              {projectsError ? <p className="error-text" role="alert">{projectsError}</p> : null}
            </>
          ) : null}

          {activeCapture === 'none' ? (
            <label
              className={`dropzone ${audioFile ? 'dropzone-compact' : ''} ${dragActive ? 'dropzone-active' : ''} ${isBusy ? 'dropzone-busy' : ''}`}
              onDragEnter={handleDragEnter}
              onDragLeave={handleDragLeave}
              onDragOver={handleDragOver}
              onDrop={handleDrop}
            >
              <input
                ref={inputRef}
                type="file"
                accept={ACCEPTED_AUDIO_TYPES}
                onChange={handleInputChange}
                disabled={isBusy}
                className="sr-only"
                aria-label="Scegli un file audio"
              />
              {audioFile ? (
                <>
                  <span className="dropzone-compact-icon" aria-hidden="true">↺</span>
                  <span className="dropzone-compact-text">
                    <strong>{isBusy ? 'Attendi la fine del lavoro…' : 'Apri un altro audio'}</strong>
                    <span>{touchUi ? 'Tocca per scegliere' : 'Clicca o trascina qui un file'}</span>
                  </span>
                </>
              ) : (
                <>
                  <span className="dropzone-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M9 18V5l12-2v13" />
                      <circle cx="6" cy="18" r="3" />
                      <circle cx="18" cy="16" r="3" />
                    </svg>
                  </span>
                  <span className="dropzone-kicker">{isBusy ? 'Attendi…' : touchUi ? 'Tocca qui' : 'Trascina qui oppure clicca'}</span>
                  <strong>Scegli la registrazione da tagliare</strong>
                  <p>
                    MP3, M4A, WAV, OGG, FLAC, AAC, WMA, AIFF… Il file resta sul tuo dispositivo:
                    nessun upload.
                  </p>
                  {Number.isFinite(deviceLoadLimit) ? (
                    <span className="dropzone-limit">Su questo dispositivo fino a ~{Math.round(deviceLoadLimit / 1024 / 1024)} MB</span>
                  ) : null}
                </>
              )}
            </label>
          ) : null}

          {showStatusStrip ? (
          <div className="status-strip">
            <EngineChip
              engineInfo={engineInfo}
              onRetry={() => {
                ensureEngineReady().catch(() => {});
              }}
            />
            <p role="status" aria-live="polite">{statusText}</p>
          </div>
          ) : (
            <p className="sr-only" role="status" aria-live="polite">{statusText}</p>
          )}

          {!audioFile && errorText ? <p className="error-text" role="alert">{errorText}</p> : null}

          {loadJob?.active ? (
            <LoadingBar
              job={loadJob}
              engineInfo={engineInfo}
              onCancel={handleCancelAnalysis}
            />
          ) : (
            <StepsBar activeStep={activeStep} />
          )}

          {audioFile ? (
            <div className="studio">
              <div className="studio-head">
                <div>
                  <p className="section-label" role="heading" aria-level="2">01 · Ascolta e segna</p>
                  <h2 title={audioFile.name}>{audioFile.name}</h2>
                  <div className="meta-row">
                    <span>{formatClock(audioFile.duration)}</span>
                    <span>{formatBytes(audioFile.size)}</span>
                    <span>{audioFile.formatLabel}</span>
                  </div>
                </div>
                {!touchUi ? (
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => setShowShortcuts((value) => !value)}
                    title="Mostra scorciatoie da tastiera"
                  >
                    {showShortcuts ? 'Chiudi scorciatoie' : 'Scorciatoie tastiera'}
                  </button>
                ) : null}
              </div>

              {audioFile.browserPlayable === false ? (
                <div className="native-preview">
                  <p className="native-note">
                    Questo formato non si ascolta nel browser, ma puoi già tagliare per tempi
                    ed esportare. Crea l’anteprima leggera per ascoltare (l’export userà comunque l’originale).
                  </p>
                  <button
                    type="button"
                    className="primary-button"
                    onClick={handleMakePlayablePreview}
                    disabled={isBusy}
                  >
                    Crea anteprima ascoltabile
                  </button>
                </div>
              ) : (useNativePreview && !showPeaksWaveform) || previewFallbackSource === audioFile.objectUrl ? (
                <NativeAudioPreview
                  ref={waveformRef}
                  src={audioFile.objectUrl}
                  playbackRate={playbackRate}
                  onReady={handleWaveformReady}
                  onTimeUpdate={handleWaveformTimeUpdate}
                  onPlayStateChange={handleWaveformPlayStateChange}
                  onPreviewError={handleWaveformError}
                  note={previewFallbackSource === audioFile.objectUrl ? null : nativeNote}
                  progress={peaksState?.source === audioFile.objectUrl && peaksState.status === 'working' ? peaksState.frac : null}
                />
              ) : (
                <WaveformEditor
                  ref={waveformRef}
                  src={audioFile.objectUrl}
                  blob={audioFile.previewBlob ?? audioFile.blob}
                  duration={audioFile.duration}
                  cuts={waveformCuts}
                  bookmarks={bookmarks}
                  loopRegion={loopRegion}
                  playbackRate={playbackRate}
                  zoom={zoom}
                  onReady={handleWaveformReady}
                  onTimeUpdate={handleWaveformTimeUpdate}
                  onPlayStateChange={handleWaveformPlayStateChange}
                  onCutMove={handleWaveformCutMove}
                  onAddCutAt={handleWaveformAddCut}
                  onBookmarkJump={handleBookmarkJump}
                  onLoadingProgress={handleWaveformProgress}
                  onWaveformError={handleWaveformError}
                  onDecodePending={handleWaveformDecodePending}
                  sampleRate={waveformRate}
                  peaks={showPeaksWaveform ? peaksState.peaks : null}
                  startAt={showPeaksWaveform ? peaksStartAtRef.current : 0}
                />
              )}
              {waveformError ? <p className="error-text" role="alert">{waveformError}</p> : null}
              <div role="timer" className="sr-only">
                {isPlaying ? 'In riproduzione' : 'In pausa'} {formatClock(currentTime)} di {formatClock(audioFile.duration)}
              </div>

              <PlayerControls
                isPlaying={isPlaying}
                currentTime={currentTime}
                duration={audioFile.duration}
                playbackRate={playbackRate}
                zoom={zoom}
                loopRegion={loopRegion}
                loopDraft={loopDraft}
                onTogglePlay={handleTogglePlay}
                onSkip={handleSkip}
                onRateChange={handleRateChange}
                onZoomChange={handleZoomChange}
                onSetLoopStart={handleSetLoopStart}
                onSetLoopEnd={handleSetLoopEnd}
                onClearLoop={handleClearLoop}
                onAddCutHere={handleAddCutHere}
                onAddBookmarkHere={handleAddBookmarkHere}
                disabled={isBusy}
                nativeMode={useNativePreview && !showPeaksWaveform}
              />

              {showShortcuts ? (
                <div className="shortcuts-panel">
                  <p className="section-label">Scorciatoie da tastiera</p>
                  <ul className="shortcuts-list">
                    {KEYBOARD_HINTS.map((hint) => (
                      <li key={hint.action}>
                        <span className="shortcut-keys">
                          {hint.keys.map((key) => (
                            <kbd key={key}>{key}</kbd>
                          ))}
                        </span>
                        <span className="shortcut-action">{hint.action}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <BookmarksPanel
                bookmarks={bookmarks}
                onJump={handleBookmarkJump}
                onRemove={handleBookmarkRemove}
                onNoteChange={handleBookmarkNoteChange}
                disabled={isBusy}
              />
            </div>
          ) : null}

          {audioFile ? (
            <details className="advanced-disclosure">
              <summary>Pulizia audio e capitoli automatici (opzionale)</summary>
              <AutomationPanel
                silenceThresholdDb={silenceThresholdDb}
                silenceMinDuration={silenceMinDuration}
                silenceMinSegment={silenceMinSegment}
                onSilenceThresholdChange={setSilenceThresholdDb}
                onSilenceDurationChange={setSilenceMinDuration}
                onSilenceMinSegmentChange={setSilenceMinSegment}
                onDetectSilences={handleDetectSilences}
                cleanupPreset={cleanupPreset}
                onCleanupPresetChange={(presetId) => {
                  setCleanupPreset(presetId);
                  setCleanupPreview(null);
                }}
                shortenPauses={shortenPauses}
                onShortenPausesChange={setShortenPauses}
                cleanupEstimateLabel={cleanupEstimateLabel}
                cleanupPreview={cleanupPreview}
                onCleanupPreview={handleCleanupPreview}
                onCloseCleanupPreview={() => setCleanupPreview(null)}
                onApplyCleanup={handleApplyCleanup}
                onRestoreOriginal={handleRestoreOriginal}
                hasOriginalBackup={Boolean(originalAudioBackup)}
                appliedCleanup={appliedCleanup}
                disabled={isBusy}
                lastDetectionSummary={lastDetectionSummary}
              />
            </details>
          ) : null}

          {audioFile ? (
            <div className="editor-grid">
              <div className="editor-column">
                <p className="section-label" role="heading" aria-level="2">02 · Definisci i tagli</p>
                <div className="mode-switch">
                <button
                  type="button"
                  className={mode === 'equal' ? 'mode-active' : ''}
                  aria-pressed={mode === 'equal'}
                  onClick={() => setMode('equal')}
                >
                  Parti uguali
                </button>
                <button
                  type="button"
                  className={mode === 'custom' ? 'mode-active' : ''}
                  aria-pressed={mode === 'custom'}
                  onClick={() => setMode('custom')}
                >
                  Punti personalizzati
                </button>
              </div>

              {mode === 'equal' ? (
                <div className="control-panel">
                  <div className="quick-presets">
                    {[2, 3, 4].map((value) => (
                      <button
                        key={value}
                        type="button"
                        className={equalParts === value ? 'preset-active' : ''}
                        onClick={() => setEqualParts(value)}
                      >
                        {value} parti
                      </button>
                    ))}
                  </div>

                  <label className="field">
                    <span>Numero di parti uguali</span>
                    <input
                      type="range"
                      min="2"
                      max="12"
                      value={equalParts}
                      onChange={(event) => setEqualParts(Number(event.target.value))}
                    />
                    <strong>{equalParts} parti</strong>
                  </label>
                </div>
              ) : (
                <div className="control-panel">
                  <div className="custom-actions">
                    <button type="button" onClick={handleAddCutHere}>
                      Usa la posizione corrente
                    </button>
                    <button
                      type="button"
                      onClick={() => addCutAt((audioFile?.duration ?? 0) / 2)}
                    >
                      Inserisci un taglio a metà
                    </button>
                    <button
                      type="button"
                      onClick={handleUndoCuts}
                      disabled={cutsHistory.length === 0 || isBusy}
                      title="Annulla ultima modifica ai tagli (Ctrl+Z)"
                    >
                      Annulla modifica
                    </button>
                    <button
                      type="button"
                      onClick={handleSortAndCleanCuts}
                      disabled={customCuts.length < 2 || isBusy}
                      title="Ordina per tempo e rimuovi duplicati vicini"
                    >
                      Ordina e pulisci
                    </button>
                    <button
                      type="button"
                      onClick={handleCreateCutsFromBookmarks}
                      disabled={bookmarks.length === 0 || isBusy}
                      title="Crea un taglio in corrispondenza di ogni segnalibro"
                    >
                      Tagli dai segnalibri
                    </button>
                  </div>

                  <div className="timestamp-import">
                    <label className="field">
                      <span>Incolla scaletta (uno per riga: 00:00 Intro)</span>
                      <textarea
                        className="text-input timestamp-area"
                        value={timestampDraft}
                        onChange={(event) => setTimestampDraft(event.target.value)}
                        placeholder={'00:00 Introduzione\n12:30 Tema principale\n31:00 Domande'}
                        disabled={isBusy}
                        rows={3}
                      />
                    </label>
                    <button
                      type="button"
                      className="ghost-button"
                      onClick={handleImportTimestamps}
                      disabled={!timestampDraft.trim() || isBusy}
                    >
                      Crea tagli + nomi dalla scaletta
                    </button>
                    {chaptersStatus ? <p className="save-status">{chaptersStatus}</p> : null}
                  </div>

                  <p className="helper-text">
                    Puoi scrivere i punti in secondi oppure in formato <code>mm:ss</code>{' '}
                    o <code>hh:mm:ss</code>. {touchUi ? 'Doppio tocco sulla forma d’onda' : 'Doppio click sulla waveform'} per aggiungere un taglio.
                    Trascina le linee arancioni per spostarli.
                  </p>

                  <div className="cut-list">
                    {customCuts.length === 0 ? (
                      <p className="empty-text">
                        Nessun punto inserito. Premi «Usa la posizione corrente»,
                        {touchUi ? ' doppio tocco sulla forma d’onda,' : ' doppio click sulla forma d’onda,'} oppure aggiungi un tempo manuale.
                      </p>
                    ) : null}

                    {customCuts.map((point, cutIndex) => {
                      const sliderValue = clamp(
                        typeof point.position === 'number' && Number.isFinite(point.position)
                          ? point.position
                          : parseTimeInput(point.value) ?? 0,
                        0,
                        audioFile?.duration ?? 0,
                      );
                      return (
                        <div className="cut-row" key={point.id}>
                          <input
                            type="text"
                            value={point.value}
                            onChange={(event) => updateCutPoint(point.id, event.target.value)}
                            placeholder="00:30"
                            aria-label={`Taglio ${cutIndex + 1} (mm:ss o secondi)`}
                          />
                          <input
                            type="range"
                            min="0"
                            max={audioFile?.duration ?? 0}
                            step="0.1"
                            value={sliderValue}
                            onChange={(event) =>
                              updateCutPointPosition(point.id, Number(event.target.value))
                            }
                            aria-label={`Regola taglio ${cutIndex + 1} in secondi`}
                          />
                          <button type="button" onClick={() => removeCutPoint(point.id)}>
                            Rimuovi
                          </button>
                        </div>
                      );
                    })}

                    <button
                      type="button"
                      className="add-manual"
                      onClick={() =>
                        setCustomCuts((previous) => [
                          ...previous,
                          { id: createPointId(), value: '', position: null },
                        ])
                      }
                    >
                      Aggiungi un punto manuale
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="summary-stack" ref={summaryStackRef}>
            <ExportPanel
              plan={plan}
              audioFile={audioFile}
              exportFormat={exportFormat}
              onExportFormatChange={handleExportFormatChange}
              exportBitrate={exportBitrate}
              onExportBitrateChange={setExportBitrate}
              fastCopy={fastCopy}
              onFastCopyChange={handleSpeedModeChange}
              fadeSeconds={fadeSeconds}
              onFadeChange={setFadeSeconds}
              exportDest={exportDest}
              onExportDestChange={setExportDest}
              skipExisting={skipExisting}
              onSkipExistingChange={setSkipExisting}
              advisorNote={advisorNote}
              wakeHeld={wakeHeld}
              touchUi={touchUi}
              background={background}
              baseName={baseNameOverride}
              onBaseNameChange={setBaseNameOverride}
              segmentNames={segmentNames}
              onSegmentNameChange={handleSegmentNameChange}
              onPreviewSegment={handlePreviewSegment}
              previewIndex={previewIndex}
              canExport={canExport}
              isBusy={isBusy}
              isExporting={isExporting}
              exportDetail={exportDetail}
              engineInfo={engineInfo}
              naturalFormatId={naturalFormatId}
              effectiveFormatId={effectiveFormatId}
              exportEstimate={exportEstimate}
              failedExportIndex={failedExportIndex}
              onExport={processAndDownload}
              onCancelExport={handleCancelExport}
              lastResult={lastResult}
              onDownloadSingle={handleDownloadSingle}
              onDownloadZipAgain={handleDownloadZipAgain}
              loopRegion={loopRegion}
              onExportLoop={processLoopExport}
              onCopyChapters={handleCopyChapters}
              chaptersStatus={chaptersStatus}
              resumeNotice={resumeNotice}
              disabled={isBusy}
              primaryButtonRef={exportButtonRef}
            />

            {plan.error ? <p className="error-text" role="alert">{plan.error}</p> : null}
            {errorText ? <p className="error-text" role="alert">{errorText}</p> : null}

            <div className="summary-column summary-sub">
              <details className="advanced-disclosure">
                <summary>Progetto, JSON e trascrizione AI (opzionale)</summary>
                <div className="summary-sub-body">
              <div className="save-row">
                <button
                  type="button"
                  className="ghost-button"
                  onClick={handleSaveProject}
                  disabled={!audioFile || isBusy}
                  title="Salva l'audio, i tagli e i segnalibri nel browser per riprenderli più tardi"
                >
                  {currentProjectId ? 'Aggiorna progetto salvato' : 'Salva progetto'}
                </button>
                {saveStatus ? <span className="save-status">{saveStatus}</span> : null}
              </div>

              <div className="ai-studio-row">
                <div>
                  <p className="section-label">Progetto come file</p>
                  <p className="helper-text">
                    Esporta tagli, segnalibri e nomi in JSON leggero (senza audio) da condividere
                    o riaprire su un altro PC insieme allo stesso file audio.
                  </p>
                </div>
                <div className="ai-studio-actions">
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={handleExportProjectJson}
                    disabled={!audioFile || isBusy}
                  >
                    Esporta JSON
                  </button>
                  <label className="ghost-button ghost-file">
                    Importa JSON
                    <input
                      type="file"
                      accept="application/json,.json"
                      onChange={handleImportProjectJson}
                      disabled={!audioFile || isBusy}
                      className="sr-only"
                      aria-label="Importa progetto JSON"
                    />
                  </label>
                </div>
                {projectJsonStatus ? <p className="save-status">{projectJsonStatus}</p> : null}
              </div>

              <div className="ai-studio-row">
                <div>
                  <p className="section-label">Trascrizione con Gemini</p>
                  <p className="helper-text">
                    Scarica una copia leggera (mono 16 kHz, AAC 32 kbps) pronta per essere
                    caricata su Google AI Studio.
                  </p>
                </div>
                <div className="ai-studio-actions">
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={handleExportForAiStudio}
                    disabled={!audioFile || isBusy}
                  >
                    Esporta per AI Studio
                  </button>
                  <a
                    className="ghost-link"
                    href="https://aistudio.google.com/"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Apri AI Studio ↗
                  </a>
                </div>
              </div>

              <p className="helper-text">
                I progetti salvati restano in questo browser, anche offline.
              </p>
              {technicalLog ? (
                <p className="helper-text technical-log" title="Ultimo messaggio del motore di elaborazione">
                  Dettaglio tecnico: {technicalLog}
                </p>
              ) : null}
                </div>
              </details>
            </div>
            </div>
          </div>
        ) : (
          <p className="empty-text steps-hint">
            Scegli un audio: poi potrai ascoltarlo, decidere le parti e scaricarle già rinominate.
          </p>
        )}
        </section>

        {!audioFile ? (
          <section className="details">
            <div className="detail">
              <p className="section-label">Veloce</p>
              <strong>Pochi secondi, anche per ore di audio.</strong>
              <p>
                Le parti MP3 e M4A si tagliano senza ricodifica: qualità identica all’originale
                e nessuna attesa, anche da telefono o tablet.
              </p>
            </div>

            <div className="detail">
              <p className="section-label">Privato</p>
              <strong>Il file non lascia il tuo dispositivo.</strong>
              <p>
                Tutto avviene nel browser: niente upload, niente account. Dopo la prima visita
                funziona anche offline.
              </p>
            </div>

            <div className="detail">
              <p className="section-label">Semplice</p>
              <strong>Scegli, dividi, scarica.</strong>
              <p>
                Dividi in parti uguali o nei punti che preferisci e scarica ogni parte già
                rinominata: «parte 1», «parte 2»…
              </p>
            </div>
          </section>
        ) : null}

        <footer className="site-footer">
          <p>
            Realizzato da{' '}
            <a
              href="https://www.webnovis.com"
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="webnovis-link"
            >
              WebNovis
            </a>
          </p>
          <p>
            <button
              type="button"
              className="mini-button"
              onClick={async () => {
                const confirmed = window.confirm(
                  'Pulire cache e ricaricare? Risolve versioni bloccate o file corrotti. I progetti salvati restano.',
                );
                if (confirmed) {
                  await hardResetApp();
                }
              }}
              title="Svuota le cache dell'app e ricarica (i progetti salvati restano)"
            >
              Problemi? Pulisci cache e ricarica
            </button>
          </p>
        </footer>
      </main>
      <StickyExportBar
        visible={showStickyCta}
        partsCount={plan.segments.length}
        formatLabel={formatBadge}
        speedHint={exportEstimate ? exportEstimate.label : ''}
        disabled={!canExport}
        onExport={processAndDownload}
      />
      {/* Durante l'export il pannello «Scarica» mostra già avanzamento e «Annulla»:
          il dock fisso gli finirebbe sopra, quindi compare solo a pannello fuori schermo. */}
      <ActivityDock activity={isExporting && summaryInView ? null : activity} />
      <Toaster
        toasts={toasts}
        onDismiss={(id) => {
          if (toasts.some((toast) => toast.id === id && toast.kind === 'error')) {
            setErrorText('');
          }
          dismissToast(id);
        }}
      />
    </div>
  );
}
