import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  buildExportArgs,
  buildSegmentFileName,
  canFastCopy,
  describeFfmpegFailure,
  detectAudioContainer,
  detectAudioContainerFromBytes,
  estimateExportBytes,
  getExportFormat,
  isFastCopyIncompatibleError,
  naturalCopyFormat,
  sanitizeFileName,
} from './export.js';

test('getExportFormat falls back to m4a', () => {
  assert.equal(getExportFormat('unknown').id, 'm4a');
  assert.equal(getExportFormat('mp3').codec, 'libmp3lame');
});

test('sanitizeFileName strips illegal chars and limits length', () => {
  assert.equal(sanitizeFileName('lezione: 1/2?*'), 'lezione 12');
  assert.equal(sanitizeFileName(''), 'audio');
  assert.ok(sanitizeFileName('x'.repeat(500)).length <= 120);
});

test('buildSegmentFileName supports custom labels', () => {
  assert.equal(buildSegmentFileName('lezione', 1, '.m4a'), 'lezione - parte 1.m4a');
  assert.equal(
    buildSegmentFileName('lezione', 2, 'mp3', 'introduzione'),
    'lezione - 02 - introduzione.mp3',
  );
});

test('buildExportArgs uses accurate seek + re-encode by default', () => {
  const args = buildExportArgs({
    segment: { start: 10, duration: 20 },
    inputName: 'in.m4a',
    outputName: 'out.m4a',
    formatId: 'm4a',
    bitrateKbps: 128,
  });
  assert.ok(args.includes('-c:a'));
  assert.ok(args.includes('aac'));
  assert.ok(args.includes('-b:a'));
  // -ss after input position is not used; we use accurate -ss before -i with -t after
  assert.equal(args[args.indexOf('-ss') + 1], '10.000');
  assert.ok(args.includes('+faststart'));
  assert.ok(args.includes('-y'));
});

test('buildExportArgs supports fast copy without re-encode', () => {
  const args = buildExportArgs({
    segment: { start: 0, duration: 5 },
    inputName: 'in.m4a',
    outputName: 'out.m4a',
    formatId: 'm4a',
    fastCopy: true,
  });
  assert.ok(args.includes('copy'));
  assert.ok(!args.includes('aac'));
});

test('buildExportArgs adds fade filter when requested', () => {
  const args = buildExportArgs({
    segment: { start: 0, duration: 30 },
    inputName: 'in.mp3',
    outputName: 'out.mp3',
    formatId: 'mp3',
    bitrateKbps: 192,
    fadeSeconds: 1,
  });
  const afIndex = args.indexOf('-af');
  assert.ok(afIndex > -1);
  assert.match(args[afIndex + 1], /afade/);
});

test('buildExportArgs skips fade when segment too short', () => {
  const args = buildExportArgs({
    segment: { start: 0, duration: 1 },
    inputName: 'in.mp3',
    outputName: 'out.mp3',
    formatId: 'mp3',
    fadeSeconds: 1,
  });
  assert.ok(!args.includes('-af'));
});

test('canFastCopy only for matching containers', () => {
  assert.equal(canFastCopy({ formatId: 'm4a', sourceExtension: '.m4a' }), true);
  assert.equal(canFastCopy({ formatId: 'm4a', sourceExtension: '.mp3' }), false);
  assert.equal(canFastCopy({ formatId: 'wav', sourceExtension: '.wav' }), false);
});

test('estimateExportBytes scales with bitrate and duration', () => {
  const small = estimateExportBytes({ durationSeconds: 60, bitrateKbps: 64, formatId: 'm4a' });
  const big = estimateExportBytes({ durationSeconds: 60, bitrateKbps: 256, formatId: 'm4a' });
  assert.ok(big > small);
  const wav = estimateExportBytes({ durationSeconds: 60, bitrateKbps: 0, formatId: 'wav' });
  assert.ok(wav > big);
});

test('buildExportArgs encodes ogg with libvorbis and no movflags', () => {
  const args = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'in.wav',
    outputName: 'out.ogg',
    formatId: 'ogg',
    bitrateKbps: 128,
  });
  assert.ok(args.includes('libvorbis'));
  assert.ok(args.includes('-b:a'));
  assert.ok(!args.includes('+faststart'));
});

test('buildExportArgs encodes wav as pcm without bitrate flag', () => {
  const args = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'in.m4a',
    outputName: 'out.wav',
    formatId: 'wav',
    bitrateKbps: 128,
  });
  assert.ok(args.includes('pcm_s16le'));
  assert.ok(!args.includes('-b:a'));
  assert.ok(!args.includes('+faststart'));
});

test('buildExportArgs snaps mp3 bitrate to the nearest supported value', () => {
  const at100 = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'i', outputName: 'o', formatId: 'mp3', bitrateKbps: 100,
  });
  assert.equal(at100[at100.indexOf('-b:a') + 1], '96k');
  const at200 = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'i', outputName: 'o', formatId: 'mp3', bitrateKbps: 200,
  });
  assert.equal(at200[at200.indexOf('-b:a') + 1], '192k');
  const at300 = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'i', outputName: 'o', formatId: 'mp3', bitrateKbps: 300,
  });
  assert.equal(at300[at300.indexOf('-b:a') + 1], '320k');
});

test('buildExportArgs ignores fastCopy for wav and ogg', () => {
  const wavArgs = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'in.wav', outputName: 'out.wav', formatId: 'wav', fastCopy: true,
  });
  assert.ok(wavArgs.includes('pcm_s16le'));
  assert.ok(!wavArgs.includes('copy'));
  const oggArgs = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'in.ogg', outputName: 'out.ogg', formatId: 'ogg', fastCopy: true,
  });
  assert.ok(oggArgs.includes('libvorbis'));
  assert.ok(!oggArgs.includes('copy'));
});

test('buildExportArgs skips fade when duration equals twice the fade', () => {
  const args = buildExportArgs({
    segment: { start: 0, duration: 2 },
    inputName: 'in.mp3', outputName: 'out.mp3', formatId: 'mp3', fadeSeconds: 1,
  });
  assert.ok(!args.includes('-af'));
});

test('buildExportArgs caps fade at 5 seconds', () => {
  const args = buildExportArgs({
    segment: { start: 0, duration: 30 },
    inputName: 'in.mp3', outputName: 'out.mp3', formatId: 'mp3', fadeSeconds: 10,
  });
  const filter = args[args.indexOf('-af') + 1];
  assert.equal(filter, 'afade=t=in:st=0:d=5,afade=t=out:st=25.000:d=5');
});

test('sanitizeFileName keeps unicode and documents edge inputs', () => {
  assert.equal(sanitizeFileName('CON'), 'CON');
  assert.equal(sanitizeFileName('../evil'), '..evil');
  assert.equal(sanitizeFileName('🎧 lezione 1'), '🎧 lezione 1');
  assert.equal(sanitizeFileName('  a   b  '), 'a b');
  assert.equal(sanitizeFileName(null), 'audio');
  assert.equal(sanitizeFileName('   '), 'audio');
});

test('sanitizeFileName strips control characters only via trimming, keeps inner ones', () => {
  assert.equal(sanitizeFileName('\u0000test\u001f'), '\u0000test\u001f');
});

test('canFastCopy matrix across formats and source extensions', () => {
  for (const src of ['.m4a', '.aac', '.mp4', '.MP4']) {
    assert.equal(canFastCopy({ formatId: 'm4a', sourceExtension: src }), true, src);
  }
  for (const src of ['.mp3', '.wav', '.ogg', '', undefined]) {
    assert.equal(canFastCopy({ formatId: 'm4a', sourceExtension: src }), false, String(src));
  }
  assert.equal(canFastCopy({ formatId: 'mp3', sourceExtension: '.mp3' }), true);
  assert.equal(canFastCopy({ formatId: 'mp3', sourceExtension: '.MP3' }), true);
  assert.equal(canFastCopy({ formatId: 'mp3', sourceExtension: '.m4a' }), false);
  assert.equal(canFastCopy({ formatId: 'wav', sourceExtension: '.wav' }), false);
  assert.equal(canFastCopy({ formatId: 'ogg', sourceExtension: '.ogg' }), false);
});

test('getExportFormat falls back to m4a for missing ids', () => {
  assert.equal(getExportFormat(undefined).id, 'm4a');
  assert.equal(getExportFormat(null).id, 'm4a');
});

test('estimateExportBytes uses exact wav size and bitrate fallback', () => {
  assert.equal(
    estimateExportBytes({ durationSeconds: 60, bitrateKbps: 0, formatId: 'wav' }),
    60 * 44100 * 2 * 2,
  );
  assert.equal(
    estimateExportBytes({ durationSeconds: 60, bitrateKbps: NaN, formatId: 'mp3' }),
    Math.round((128 * 1000 * 60) / 8),
  );
});

test('buildSegmentFileName normalizes extension and strips label chars', () => {
  assert.equal(buildSegmentFileName('', 1, '.m4a'), 'audio - parte 1.m4a');
  assert.equal(buildSegmentFileName('lez', 3, 'mp3', 'a/b:c'), 'lez - 03 - abc.mp3');
});

test('flac exports lossless compressed without bitrate flag', () => {
  const args = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'in.m4a',
    outputName: 'out.flac',
    formatId: 'flac',
    bitrateKbps: 128,
  });
  assert.ok(args.includes('flac'));
  assert.ok(args.includes('-compression_level'));
  assert.ok(!args.includes('-b:a'));
  assert.ok(!args.includes('+faststart'));
  assert.equal(canFastCopy({ formatId: 'flac', sourceExtension: '.flac' }), false);
  const estimate = estimateExportBytes({ durationSeconds: 60, bitrateKbps: 128, formatId: 'flac' });
  const wav = estimateExportBytes({ durationSeconds: 60, bitrateKbps: 0, formatId: 'wav' });
  assert.ok(estimate > 0 && estimate < wav);
});

test('wav export applies triangular dither without breaking fade', () => {
  const plain = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'in.m4a',
    outputName: 'out.wav',
    formatId: 'wav',
    bitrateKbps: 128,
  });
  assert.ok(plain.join(' ').includes('dither_method=triangular'));
  const faded = buildExportArgs({
    segment: { start: 0, duration: 30 },
    inputName: 'in.m4a',
    outputName: 'out.wav',
    formatId: 'wav',
    bitrateKbps: 128,
    fadeSeconds: 1,
  });
  const filter = faded[faded.indexOf('-af') + 1];
  assert.ok(filter.includes('afade'));
  assert.ok(filter.includes('dither_method=triangular'));
});

test('naturalCopyFormat maps sources that can be cut without re-encode', () => {
  assert.equal(naturalCopyFormat('.mp3'), 'mp3');
  assert.equal(naturalCopyFormat('.MP3'), 'mp3');
  assert.equal(naturalCopyFormat('.m4a'), 'm4a');
  assert.equal(naturalCopyFormat('.aac'), 'm4a');
  assert.equal(naturalCopyFormat('.mp4'), 'm4a');
  for (const src of ['.wav', '.ogg', '.webm', '.flac', '', undefined]) {
    assert.equal(naturalCopyFormat(src), null, String(src));
  }
  for (const src of ['.mp3', '.m4a', '.aac']) {
    assert.equal(canFastCopy({ formatId: naturalCopyFormat(src), sourceExtension: src }), true, src);
  }
});

test('fast copy args avoid negative timestamps and keep m4a streamable', () => {
  const m4a = buildExportArgs({
    segment: { start: 12, duration: 30 },
    inputName: 'in.m4a', outputName: 'out.m4a', formatId: 'm4a', fastCopy: true,
  });
  assert.equal(m4a[m4a.indexOf('-avoid_negative_ts') + 1], 'make_zero');
  assert.ok(m4a.includes('+faststart'));
  // seek in input prima di -i: copia veloce senza decodifica
  assert.ok(m4a.indexOf('-ss') < m4a.indexOf('-i'));
  const mp3 = buildExportArgs({
    segment: { start: 12, duration: 30 },
    inputName: 'in.mp3', outputName: 'out.mp3', formatId: 'mp3', fastCopy: true,
  });
  assert.ok(mp3.includes('copy'));
  assert.ok(!mp3.includes('+faststart'));
  assert.equal(mp3[mp3.length - 1], 'out.mp3');
});

test('aac always uses the fast coder, other codecs never get it', () => {
  for (const bitrateKbps of [64, 128, 256]) {
    const args = buildExportArgs({
      segment: { start: 0, duration: 10 },
      inputName: 'i', outputName: 'o.m4a', formatId: 'm4a', bitrateKbps,
    });
    assert.equal(args[args.indexOf('-aac_coder') + 1], 'fast', String(bitrateKbps));
  }
  const mp3 = buildExportArgs({
    segment: { start: 0, duration: 10 },
    inputName: 'i', outputName: 'o.mp3', formatId: 'mp3', bitrateKbps: 128,
  });
  assert.ok(!mp3.includes('-aac_coder'));
});

test('describeFfmpegFailure maps common ffmpeg errors to readable text', () => {
  assert.match(describeFfmpegFailure('Stream map \'0:a:0\' matches no streams.'), /traccia audio/);
  assert.match(describeFfmpegFailure('Cannot enlarge memory arrays'), /Memoria/);
  assert.match(describeFfmpegFailure('in.m4a: Invalid data found when processing input'), /danneggiato/);
  assert.match(
    describeFfmpegFailure('[mp3 @ 0x1] Invalid audio stream. Exactly one MP3 audio stream is required.'),
    /Converti/,
  );
  assert.equal(describeFfmpegFailure('all good'), '');
  assert.equal(describeFfmpegFailure(null), '');
});

test('isFastCopyIncompatibleError recognizes muxer and codec copy failures', () => {
  assert.equal(isFastCopyIncompatibleError('[mp3 @ 0x1] Invalid audio stream. Exactly one MP3 audio stream is required.'), true);
  assert.equal(isFastCopyIncompatibleError('[out#0/mp3] Could not write header (incorrect codec parameters ?): Invalid argument'), true);
  assert.equal(isFastCopyIncompatibleError('Could not find tag for codec opus in stream #0, codec not currently supported in container'), true);
  assert.equal(isFastCopyIncompatibleError('Cannot enlarge memory arrays'), false);
  assert.equal(isFastCopyIncompatibleError(''), false);
});

test('detectAudioContainer identifies real MP3/M4A fixtures and common containers by magic bytes', async () => {
  const mp3Path = fileURLToPath(new URL('./__fixtures__/tono-3s.mp3', import.meta.url));
  const m4aPath = fileURLToPath(new URL('./__fixtures__/tono-3s.m4a', import.meta.url));
  const mp3Blob = new Blob([readFileSync(mp3Path)]);
  const m4aBlob = new Blob([readFileSync(m4aPath)]);
  assert.equal(await detectAudioContainer(mp3Blob), 'mp3');
  assert.equal(await detectAudioContainer(m4aBlob), 'mp4');

  // MP3 con copertina ID3v2 > 64 KB: legge i fotogrammi subito dopo il tag
  const id3Payload = 70000;
  const syncsafe = [
    (id3Payload >> 21) & 0x7f,
    (id3Payload >> 14) & 0x7f,
    (id3Payload >> 7) & 0x7f,
    id3Payload & 0x7f,
  ];
  const mp3Bytes = readFileSync(mp3Path);
  const bigId3 = new Uint8Array(10 + id3Payload + mp3Bytes.length);
  bigId3.set([0x49, 0x44, 0x33, 3, 0, 0, ...syncsafe], 0);
  bigId3.set(mp3Bytes, 10 + id3Payload);
  assert.equal(await detectAudioContainer(new Blob([bigId3])), 'mp3');

  const ascii = (str) => Uint8Array.from(str, (ch) => ch.charCodeAt(0));
  assert.equal(detectAudioContainerFromBytes(ascii('RIFF1234WAVEfmt ')), 'wav');
  assert.equal(detectAudioContainerFromBytes(ascii('OggS\x00\x02\x00\x00\x00\x00\x00\x00')), 'ogg');
  assert.equal(detectAudioContainerFromBytes(ascii('fLaC\x00\x00\x00\x22\x10\x00\x10\x00')), 'flac');
  assert.equal(detectAudioContainerFromBytes(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0)), 'webm');

  // MPEG-1 Layer II (MP2) 128 kbps 44100 Hz: frame length = floor(144*128000/44100) = 417
  const mp2 = new Uint8Array(900);
  mp2.set([0xff, 0xfd, 0x80, 0x00], 0);
  mp2.set([0xff, 0xfd, 0x80, 0x00], 417);
  assert.equal(detectAudioContainerFromBytes(mp2), 'mp2');
});

test('naturalCopyFormat and canFastCopy trust detected container over misleading extension', () => {
  // File M4A/MP2/WAV rinominato .mp3: non tenta più copia MP3 destinata a fallire
  assert.equal(naturalCopyFormat('.mp3', 'mp4'), 'm4a');
  assert.equal(canFastCopy({ formatId: 'mp3', sourceExtension: '.mp3', detectedContainer: 'mp4' }), false);
  assert.equal(canFastCopy({ formatId: 'm4a', sourceExtension: '.mp3', detectedContainer: 'mp4' }), true);
  assert.equal(naturalCopyFormat('.mp3', 'mp2'), null);
  assert.equal(naturalCopyFormat('.mp3', 'wav'), null);
  assert.equal(naturalCopyFormat('.mp3', 'ogg'), null);
  assert.equal(canFastCopy({ formatId: 'mp3', sourceExtension: '.mp3', detectedContainer: 'wav' }), false);
  // Vero MP3 (anche rinominato .audio) o contenitore sconosciuto (fallback estensione)
  assert.equal(naturalCopyFormat('.audio', 'mp3'), 'mp3');
  assert.equal(naturalCopyFormat('.mp3', null), 'mp3');
});
