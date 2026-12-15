import { normalizeExtension } from './segments.js';
import { parseAdtsHeader, parseMp3Header } from './peaks.js';

export const EXPORT_FORMATS = {
  m4a: {
    id: 'm4a',
    label: 'M4A (AAC)',
    description: 'Leggero e compatibile. Ideale per lezioni e parlato.',
    extension: '.m4a',
    mime: 'audio/mp4',
    codec: 'aac',
    bitrates: [64, 96, 128, 192, 256],
    defaultBitrate: 128,
    supportsFastCopy: true,
    copyHint: 'Copia veloce solo se la sorgente è già AAC/M4A.',
    needsMovflags: true,
  },
  mp3: {
    id: 'mp3',
    label: 'MP3',
    description: 'Massima compatibilità con player e auto.',
    extension: '.mp3',
    mime: 'audio/mpeg',
    codec: 'libmp3lame',
    bitrates: [64, 96, 128, 192, 256, 320],
    defaultBitrate: 128,
    supportsFastCopy: true,
    copyHint: 'Copia veloce solo se la sorgente è già MP3.',
    needsMovflags: false,
  },
  wav: {
    id: 'wav',
    label: 'WAV',
    description: 'Senza perdita. File grandi, per editing successivo.',
    extension: '.wav',
    mime: 'audio/wav',
    codec: 'pcm_s16le',
    bitrates: [],
    defaultBitrate: 0,
    supportsFastCopy: false,
    copyHint: '',
    needsMovflags: false,
  },
  ogg: {
    id: 'ogg',
    label: 'OGG Vorbis',
    description: 'Open e leggero. Ottimo per web e archivio.',
    extension: '.ogg',
    mime: 'audio/ogg',
    codec: 'libvorbis',
    bitrates: [64, 96, 128, 192, 256],
    defaultBitrate: 128,
    supportsFastCopy: false,
    copyHint: '',
    needsMovflags: false,
  },
  flac: {
    id: 'flac',
    label: 'FLAC',
    description: 'Lossless compresso. Metà peso del WAV, qualità identica.',
    extension: '.flac',
    mime: 'audio/flac',
    codec: 'flac',
    bitrates: [],
    defaultBitrate: 0,
    supportsFastCopy: false,
    copyHint: '',
    needsMovflags: false,
  },
};

export const EXPORT_FORMAT_ORDER = ['m4a', 'mp3', 'ogg', 'wav', 'flac'];

export function getExportFormat(id) {
  return EXPORT_FORMATS[id] ?? EXPORT_FORMATS.m4a;
}

export function sanitizeFileName(name) {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || 'audio';
}

export function buildSegmentFileName(baseName, index, extension, customLabel = '') {
  const safeBase = sanitizeFileName(baseName);
  const safeLabel = String(customLabel ?? '').trim().slice(0, 60).replace(/[\\/:*?"<>|]/g, '');
  const ext = normalizeExtension(extension);
  if (safeLabel) {
    return `${safeBase} - ${String(index).padStart(2, '0')} - ${safeLabel}${ext}`;
  }
  return `${safeBase} - parte ${index}${ext}`;
}

export function formatFfmpegTime(seconds) {
  return Math.max(0, Number(seconds) || 0).toFixed(3);
}

function buildFadeFilter(duration, fadeSeconds) {
  const fade = Number(fadeSeconds) || 0;
  if (!(fade > 0) || !(duration > fade * 2)) {
    return '';
  }
  const safeFade = Math.min(fade, 5);
  return `afade=t=in:st=0:d=${safeFade},afade=t=out:st=${(duration - safeFade).toFixed(3)}:d=${safeFade}`;
}

/**
 * Costruisce gli argomenti ffmpeg per un singolo segmento.
 * - fastCopy: nessun re-encode (taglio keyframe, velocissimo ma meno preciso).
 * - altrimenti seek accurato dopo -i + re-encode + fade opzionale.
 */
export function buildExportArgs({
  segment,
  inputName,
  outputName,
  formatId = 'm4a',
  bitrateKbps = 128,
  fastCopy = false,
  fadeSeconds = 0,
}) {
  const format = getExportFormat(formatId);
  const start = formatFfmpegTime(segment.start);
  const length = formatFfmpegTime(segment.duration);

  if (fastCopy && format.supportsFastCopy) {
    // Copia pacchetti: nessuna ricodifica, qualità identica e decine di volte
    // più veloce. Precisione al frame (~23-26 ms per AAC/MP3). make_zero evita
    // timestamp negativi dopo il seek (player che sbagliano durata/inizio).
    const copyArgs = [
      '-hide_banner',
      '-nostats',
      '-y',
      '-ss', start,
      '-t', length,
      '-i', inputName,
      '-map', '0:a:0',
      '-vn',
      '-sn',
      '-c:a', 'copy',
      '-avoid_negative_ts', 'make_zero',
    ];
    if (format.needsMovflags) {
      copyArgs.push('-movflags', '+faststart');
    }
    copyArgs.push(outputName);
    return copyArgs;
  }

  const args = [
    '-hide_banner',
    '-nostats',
    '-y',
    '-ss', start,
    '-i', inputName,
    '-t', length,
    '-map', '0:a:0',
    '-vn',
    '-sn',
  ];

  const fadeFilter = buildFadeFilter(segment.duration, fadeSeconds);
  const filters = [];
  if (fadeFilter) {
    filters.push(fadeFilter);
  }

  if (format.id === 'wav') {
    // Dither triangolare col resampler integrato (sempre disponibile nel core wasm):
    // evita distorsione di quantizzazione su fade e code a basso livello
    // quando la sorgente è a profondità maggiore di 16 bit.
    filters.push('aresample=dither_method=triangular');
  }
  if (filters.length > 0) {
    args.push('-af', filters.join(','));
  }

  if (format.id === 'wav') {
    args.push('-c:a', format.codec);
  } else if (format.id === 'flac') {
    args.push('-c:a', format.codec, '-compression_level', '5');
  } else {
    const available = format.bitrates.length > 0 ? format.bitrates : [bitrateKbps];
    const nearest = available.reduce((best, candidate) =>
      Math.abs(candidate - bitrateKbps) < Math.abs(best - bitrateKbps) ? candidate : best,
    );
    args.push('-c:a', format.codec, '-b:a', `${nearest}k`);
    if (format.id === 'm4a') {
      // Coder AAC "fast": 2x più veloce del twoloop a 128k e ~9x a 256k
      // (misurato nel core wasm single-thread), differenza non udibile.
      args.push('-aac_coder', 'fast');
    }
  }

  if (format.needsMovflags) {
    args.push('-movflags', '+faststart');
  }

  args.push(outputName);
  return args;
}

const MP2_BITRATES = {
  v1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0],
  v2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
};
const MPEG_SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function asciiTag(bytes, start, length) {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[start + i] ?? 0);
  }
  return out;
}

function id3TagSize(bytes) {
  if (!bytes || bytes.length < 10 || asciiTag(bytes, 0, 3) !== 'ID3') {
    return 0;
  }
  const size = ((bytes[6] & 0x7f) << 21)
    | ((bytes[7] & 0x7f) << 14)
    | ((bytes[8] & 0x7f) << 7)
    | (bytes[9] & 0x7f);
  return 10 + size + ((bytes[5] & 0x10) ? 10 : 0);
}

function parseMp2Header(bytes, pos) {
  if (!bytes || pos + 4 > bytes.length) return null;
  const b1 = bytes[pos + 1];
  const b2 = bytes[pos + 2];
  if (bytes[pos] !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const version = (b1 >> 3) & 3;
  const layer = (b1 >> 1) & 3;
  if (version === 1 || layer !== 2) return null;
  const bitrateIndex = b2 >> 4;
  const rateIndex = (b2 >> 2) & 3;
  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const kbps = (version === 3 ? MP2_BITRATES.v1 : MP2_BITRATES.v2)[bitrateIndex];
  const sampleRate = MPEG_SAMPLE_RATES[version][rateIndex];
  const padding = (b2 >> 1) & 1;
  const length = Math.floor((144 * kbps * 1000) / sampleRate) + padding;
  return length >= 24 ? { length } : null;
}

function scanFrameContainer(bytes, startOffset = 0) {
  const limit = Math.min(bytes.length - 8, startOffset + 16384);
  for (let pos = startOffset; pos < limit; pos += 1) {
    if (bytes[pos] !== 0xff) continue;
    const mp3 = parseMp3Header(bytes, pos);
    if (mp3 && parseMp3Header(bytes, pos + mp3.length)) return 'mp3';
    const adts = parseAdtsHeader(bytes, pos);
    if (adts && parseAdtsHeader(bytes, pos + adts.length)) return 'adts';
    const mp2 = parseMp2Header(bytes, pos);
    if (mp2 && parseMp2Header(bytes, pos + mp2.length)) return 'mp2';
  }
  return null;
}

/**
 * Riconosce il contenitore/codec reale dai primi byte del file (non
 * dall'estensione, spesso rinominata: es. un M4A/WAV/MP2 salvato come .mp3).
 * Ritorna 'mp3' | 'mp4' | 'adts' | 'wav' | 'ogg' | 'flac' | 'webm' | 'mp2' | null.
 */
export function detectAudioContainerFromBytes(bytes) {
  if (!bytes || bytes.length < 12) {
    return null;
  }
  if (asciiTag(bytes, 0, 4) === 'RIFF' && asciiTag(bytes, 8, 4) === 'WAVE') return 'wav';
  if (asciiTag(bytes, 4, 4) === 'ftyp') return 'mp4';
  if (asciiTag(bytes, 0, 4) === 'OggS') return 'ogg';
  if (asciiTag(bytes, 0, 4) === 'fLaC') return 'flac';
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'webm';
  const start = id3TagSize(bytes);
  if (start >= bytes.length) {
    return null;
  }
  return scanFrameContainer(bytes, start);
}

/**
 * Legge al massimo 64 KB (+16 KB dopo un eventuale tag ID3v2 grande con
 * copertina) per riconoscere il contenitore reale di un File/Blob. Non lancia.
 */
export async function detectAudioContainer(blob) {
  try {
    if (!blob || !(blob.size > 0) || typeof blob.slice !== 'function') {
      return null;
    }
    const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, 65536)).arrayBuffer());
    const direct = detectAudioContainerFromBytes(head);
    if (direct) {
      return direct;
    }
    const id3End = id3TagSize(head);
    if (id3End > 0 && id3End < blob.size && id3End + 16384 > head.length) {
      const afterId3 = new Uint8Array(await blob.slice(id3End, Math.min(blob.size, id3End + 16384)).arrayBuffer());
      return scanFrameContainer(afterId3, 0);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Formato di uscita in cui la sorgente si può tagliare SENZA ricodifica
 * (stesso codec/container), null se serve convertire.
 * Se il contenitore reale è stato riconosciuto dai byte, prevale sull'estensione.
 */
export function naturalCopyFormat(sourceExtension, detectedContainer = null) {
  if (detectedContainer) {
    if (detectedContainer === 'mp3') return 'mp3';
    if (detectedContainer === 'mp4' || detectedContainer === 'adts') return 'm4a';
    return null;
  }
  const src = String(sourceExtension || '').toLowerCase();
  if (src === '.mp3') {
    return 'mp3';
  }
  if (['.m4a', '.aac', '.mp4'].includes(src)) {
    return 'm4a';
  }
  return null;
}

export function canFastCopy({ formatId, sourceExtension, detectedContainer = null }) {
  const format = getExportFormat(formatId);
  if (!format.supportsFastCopy) {
    return false;
  }
  return naturalCopyFormat(sourceExtension, detectedContainer) === format.id;
}

export function estimateExportBytes({ durationSeconds, bitrateKbps, formatId }) {
  const format = getExportFormat(formatId);
  if (format.id === 'wav') {
    return Math.round(durationSeconds * 44100 * 2 * 2);
  }
  if (format.id === 'flac') {
    // Lossless compresso: ~55% del WAV per parlato/musica tipici.
    return Math.round(durationSeconds * 44100 * 2 * 2 * 0.55);
  }
  const kbps = Number(bitrateKbps) || format.defaultBitrate || 128;
  return Math.round((kbps * 1000 * durationSeconds) / 8);
}

/**
 * Riconosce gli errori del muxer/codec FFmpeg quando `-c:a copy` non è
 * compatibile con il contenitore di uscita (es. M4A/MP2/WAV rinominato .mp3,
 * oppure MP4 con codec non AAC). In questi casi si può ripiegare sulla
 * ricodifica nel formato richiesto invece di far fallire l'export.
 */
export function isFastCopyIncompatibleError(logText) {
  const text = String(logText ?? '');
  if (!text) {
    return false;
  }
  return /Invalid audio stream|Exactly one MP3 audio stream is required|Could not write header|codec not currently supported in container|Could not find tag for codec|Tag .* incompatible|Unsupported codec|malformed bitstream|Error muxing a packet/i.test(text);
}

/**
 * Traduce la coda del log FFmpeg in un messaggio comprensibile.
 * Ritorna '' se non riconosce la causa (resta il messaggio generico).
 */
export function describeFfmpegFailure(logText) {
  const text = String(logText ?? '');
  if (!text) {
    return '';
  }
  if (/matches no streams|does not contain any stream|Output file .* does not contain any stream/i.test(text)) {
    return 'Il file non contiene una traccia audio utilizzabile.';
  }
  if (/Cannot enlarge memory|out of memory|memory access out of bounds|Cannot allocate memory|OOM/i.test(text)) {
    return 'Memoria del browser esaurita: chiudi altre schede, aumenta il numero di parti o usa un file più leggero.';
  }
  if (isFastCopyIncompatibleError(text)) {
    return 'Il formato interno del file non è compatibile con il taglio rapido senza ricodifica: scegli «Converti».';
  }
  if (/Invalid data found when processing input|moov atom not found|could not find codec parameters/i.test(text)) {
    return 'Il file sembra danneggiato o in un formato non supportato.';
  }
  if (/Unknown encoder|Encoder not found/i.test(text)) {
    return 'Formato di uscita non supportato da questo motore: scegli M4A o MP3.';
  }
  if (/No space left|Quota|QuotaExceeded/i.test(text)) {
    return 'Spazio su disco esaurito durante la scrittura.';
  }
  return '';
}
