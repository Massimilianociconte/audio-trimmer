import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateWaveformBytes,
  isIOS,
  isAndroid,
  isMobileDevice,
  shouldPreloadEngine,
  mobileLoadLimitBytes,
  shouldUseNativePreview,
  shouldPrefetchEngine,
  shouldWarmEngineInBackground,
  resolveExportModeForDevice,
  waveformSampleRate,
} from './device.js';

const desktop = {
  navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', deviceMemory: 8, hardwareConcurrency: 8 },
  matchMedia: () => ({ matches: false }),
};

const iPad = {
  navigator: {
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)',
    maxTouchPoints: 5,
    deviceMemory: 4,
    hardwareConcurrency: 4,
  },
  matchMedia: (query) => ({ matches: String(query).includes('coarse') }),
};

const android = {
  navigator: {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)',
    deviceMemory: 6,
    hardwareConcurrency: 8,
    connection: { saveData: false },
  },
  matchMedia: (query) => ({ matches: String(query).includes('coarse') }),
};

describe('device', () => {
  it('rileva iOS, Android e desktop', () => {
    assert.equal(isIOS(iPad), true);
    assert.equal(isIOS(desktop), false);
    assert.equal(isAndroid(android), true);
    assert.equal(isAndroid(desktop), false);
    assert.equal(isMobileDevice(desktop), false);
    assert.equal(isMobileDevice(iPad), true);
    assert.equal(isMobileDevice(android), true);
  });

  it('preload wasm solo su desktop senza risparmi dati', () => {
    assert.equal(shouldPreloadEngine(desktop), true);
    assert.equal(shouldPreloadEngine(iPad), false);
    assert.equal(shouldPreloadEngine(android), false);
    assert.equal(
      shouldPreloadEngine({ navigator: { ...desktop.navigator, connection: { saveData: true } }, matchMedia: desktop.matchMedia }),
      false,
    );
  });

  it('la selezione File non impone un limite arbitrario alla dimensione', () => {
    assert.equal(mobileLoadLimitBytes(desktop), Infinity);
    assert.equal(mobileLoadLimitBytes(iPad), Infinity);
    // Le allocazioni effettive hanno guardie separate dalla selezione.
    assert.equal(mobileLoadLimitBytes(android), Infinity);
  });

  it('stima PCM della waveform a 8kHz stereo', () => {
    // 30min stereo = 1800×8000×2×4 = 115_200_000 byte esatti
    assert.equal(estimateWaveformBytes(1800), 115200000);
    assert.equal(estimateWaveformBytes(0), 0);
    assert.equal(estimateWaveformBytes(NaN), 0);
  });

  it('anteprima nativa su PCM stimato, non su byte compressi', () => {
    assert.equal(shouldUseNativePreview({ sizeBytes: 10 * 1024 * 1024, durationSeconds: 60 }, desktop), false);
    // 14MB compressi ma 30min di PCM ≈ 115MB: nativa anche su desktop per lo staging del decoder
    assert.equal(shouldUseNativePreview({ sizeBytes: 14 * 1024 * 1024, durationSeconds: 1800 }, iPad), true);
    assert.equal(shouldUseNativePreview({ sizeBytes: 14 * 1024 * 1024, durationSeconds: 1800 }, desktop), true);
    // 20min stereo ≈ 77MB PCM > 60MB: nativa anche sotto gli 80MB compressi
    assert.equal(shouldUseNativePreview({ sizeBytes: 60 * 1024 * 1024, durationSeconds: 1200 }, android), true);
    assert.equal(shouldUseNativePreview({ sizeBytes: 10 * 1024 * 1024, durationSeconds: 60 }, iPad), false);
    assert.equal(shouldUseNativePreview({ sizeBytes: 90 * 1024 * 1024, durationSeconds: 60 }, iPad), true);
    // Guardia assoluta desktop: 3h di PCM o 300MB di file
    assert.equal(shouldUseNativePreview({ sizeBytes: 10 * 1024 * 1024, durationSeconds: 10800 }, desktop), true);
    assert.equal(shouldUseNativePreview({ sizeBytes: 300 * 1024 * 1024, durationSeconds: 60 }, desktop), true);
  });

  it('su iOS i singoli diventano ZIP unico', () => {
    assert.deepEqual(resolveExportModeForDevice('singles', iPad), {
      mode: 'zip-classic',
      note: 'Su iPhone/iPad uso un unico ZIP (iOS blocca i download multipli).',
    });
    assert.deepEqual(resolveExportModeForDevice('singles', desktop).mode, 'singles');
    assert.deepEqual(resolveExportModeForDevice('zip-classic', iPad).mode, 'zip-classic');
    // Android in automatico con 2 parti: file singoli in «Download», niente ZIP da estrarre.
    const androidPhone = { navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' } };
    assert.equal(
      resolveExportModeForDevice('zip-classic', androidPhone, { preference: 'auto', segmentCount: 2 }).mode,
      'singles',
    );
    // Oltre 2 parti i download programmatici in sequenza vengono bloccati da
    // Chrome Android dopo il primo: unico ZIP (un solo download, affidabile).
    const manyParts = resolveExportModeForDevice('zip-classic', androidPhone, { preference: 'auto', segmentCount: 4 });
    assert.equal(manyParts.mode, 'zip-classic');
    assert.match(manyParts.note, /ZIP/);
    // Senza conteggio noto non si rischiano download multipli silenziosamente persi.
    assert.equal(resolveExportModeForDevice('zip-classic', androidPhone, { preference: 'auto' }).mode, 'zip-classic');
    // Scelta esplicita dell'utente: si rispetta.
    assert.equal(resolveExportModeForDevice('zip-classic', androidPhone, { preference: 'zip-classic' }).mode, 'zip-classic');
    assert.equal(
      resolveExportModeForDevice('singles', androidPhone, { preference: 'singles', segmentCount: 6 }).mode,
      'singles',
    );
    assert.equal(resolveExportModeForDevice('zip-classic', desktop, { preference: 'auto' }).mode, 'zip-classic');
  });

  it('Android con «Salva file» (Chrome 157 su Galaxy Tab S8): niente cartella, ZIP su disco', () => {
    const picker = () => Promise.resolve({});
    const tabS8 = {
      navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36' },
      showSaveFilePicker: picker,
      showDirectoryPicker: picker,
    };
    const heavy = resolveExportModeForDevice('folder', tabS8, { preference: 'auto', segmentCount: 2 });
    assert.equal(heavy.mode, 'zip-stream');
    assert.match(heavy.note, /Salva/);
    assert.equal(resolveExportModeForDevice('folder', tabS8, { preference: 'auto', segmentCount: 12 }).mode, 'zip-stream');
    // Cartella scelta a mano: si rispetta.
    assert.equal(resolveExportModeForDevice('folder', tabS8, { preference: 'folder' }).mode, 'folder');
    // ZIP su disco già scelto dall'advisor: invariato.
    assert.equal(resolveExportModeForDevice('zip-stream', tabS8, { preference: 'auto' }).mode, 'zip-stream');
    // Android senza «Salva file»: la cartella resta l'unica scrittura su disco.
    const { showSaveFilePicker, ...noSavePicker } = tabS8;
    assert.equal(typeof showSaveFilePicker, 'function');
    assert.equal(resolveExportModeForDevice('folder', noSavePicker, { preference: 'auto' }).mode, 'folder');
    // Desktop e iPad: invariati.
    const desktopChrome = {
      navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36' },
      showSaveFilePicker: picker,
      showDirectoryPicker: picker,
    };
    assert.equal(resolveExportModeForDevice('folder', desktopChrome, { preference: 'auto' }).mode, 'folder');
    const iPad = {
      navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 5 },
      showSaveFilePicker: picker,
    };
    assert.equal(resolveExportModeForDevice('folder', iPad, { preference: 'auto' }).mode, 'folder');
  });

  it('warm-up motore solo su desktop adeguati, senza risparmio dati / 2G', () => {
    assert.equal(shouldWarmEngineInBackground(desktop), true);
    assert.equal(shouldWarmEngineInBackground(android), false);
    assert.equal(shouldWarmEngineInBackground(iPad), false);
    assert.equal(shouldWarmEngineInBackground({ ...desktop, navigator: { ...desktop.navigator, deviceMemory: 2 } }), false);
    assert.equal(shouldWarmEngineInBackground({ ...desktop, navigator: { ...desktop.navigator, hardwareConcurrency: 2 } }), false);
    assert.equal(shouldWarmEngineInBackground({ navigator: { connection: { saveData: true } } }), false);
    assert.equal(shouldWarmEngineInBackground({ navigator: { connection: { effectiveType: '2g' } } }), false);
    assert.equal(shouldWarmEngineInBackground({}), true);
  });

  it('mobile e tablet scaricano in anticipo il motore (senza compilarlo) tranne con Risparmio dati o 2G', () => {
    assert.equal(shouldPrefetchEngine(android), true);
    assert.equal(shouldPrefetchEngine(iPad), true);
    assert.equal(shouldPrefetchEngine(desktop), true);
    assert.equal(shouldPrefetchEngine({ navigator: { connection: { saveData: true } } }), false);
    assert.equal(shouldPrefetchEngine({ navigator: { connection: { effectiveType: 'slow-2g' } } }), false);
  });

  it('PC deboli usano l’anteprima leggera prima dei PC potenti', () => {
    const lowEnd = {
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', deviceMemory: 4, hardwareConcurrency: 4 },
      matchMedia: () => ({ matches: false }),
    };
    // 1h stereo: lo staging del decoder eccede il budget anche sul PC potente.
    assert.equal(shouldUseNativePreview({ sizeBytes: 60 * 1024 * 1024, durationSeconds: 3600 }, desktop), true);
    assert.equal(shouldUseNativePreview({ sizeBytes: 60 * 1024 * 1024, durationSeconds: 3600 }, lowEnd), true);
    assert.equal(shouldUseNativePreview({ sizeBytes: 10 * 1024 * 1024, durationSeconds: 60 }, lowEnd), false);
  });

  it('decodifica la forma d’onda a 3 kHz sui dispositivi deboli che lo supportano', () => {
    class OfflineOk {
      constructor(channels, length, rate) {
        if (rate < 3000) {
          throw new Error('NotSupportedError');
        }
      }
    }
    class OfflineMin8k {
      constructor(channels, length, rate) {
        if (rate < 8000) {
          throw new Error('NotSupportedError');
        }
      }
    }
    assert.equal(waveformSampleRate({ ...android, OfflineAudioContext: OfflineOk }), 3000);
    assert.equal(waveformSampleRate({ ...android, OfflineAudioContext: OfflineMin8k }), 8000);
    assert.equal(waveformSampleRate({ ...desktop, OfflineAudioContext: OfflineOk }), 8000);
    assert.equal(waveformSampleRate(android), 8000);
    assert.equal(estimateWaveformBytes(3600, 3000), 3600 * 3000 * 2 * 4);
    // Lo staging nativo protegge gli audio lunghi anche a 3 kHz
    const phone = { ...android, OfflineAudioContext: OfflineOk };
    assert.equal(shouldUseNativePreview({ sizeBytes: 50 * 1024 * 1024, durationSeconds: 3600, sampleRate: 8000 }, phone), true);
    assert.equal(shouldUseNativePreview({ sizeBytes: 10 * 1024 * 1024, durationSeconds: 1800 }, phone), true);
  });
});

it('waveform guards include compressed input copies in peak memory', () => {
 assert.equal(shouldUseNativePreview({sizeBytes:250*1024*1024,durationSeconds:1486},desktop),true);
 assert.equal(shouldUseNativePreview({sizeBytes:100*1024*1024,durationSeconds:594},iPad),true);
});

it('Android in modalità desktop (DeX/sito desktop) resta Android via UA-CH o puntatore/platform', () => {
  // UA desktop senza "Android", con Sec-CH-UA-Platform "Android".
  const dexTablet = {
    navigator: {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
      userAgentData: { platform: 'Android', mobile: true },
      maxTouchPoints: 5,
    },
    matchMedia: () => ({ matches: false }),
  };
  assert.equal(isAndroid(dexTablet), true);
  assert.equal(isMobileDevice(dexTablet), true);
  // Galaxy Tab S8 in Chrome con "Sito desktop" (attivo di default sui tablet >= 10"):
  // sia UA sia userAgentData.platform diventano "Linux", ma il puntatore primario è touch.
  const tabS8DesktopSite = {
    navigator: {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
      userAgentData: { platform: 'Linux', mobile: false },
      platform: 'Linux x86_64',
      maxTouchPoints: 5,
    },
    matchMedia: (query) => ({ matches: String(query).includes('coarse') }),
  };
  assert.equal(isAndroid(tabS8DesktopSite), true);
  assert.equal(isMobileDevice(tabS8DesktopSite), true);
  // Tablet Android ARM con tastiera/trackpad collegati (pointer fine, platform aarch64 + touch).
  const tabS8ArmKeyboard = {
    navigator: {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/157.0.0.0 Safari/537.36',
      userAgentData: { platform: 'Linux', mobile: false },
      platform: 'Linux aarch64',
      maxTouchPoints: 5,
    },
    matchMedia: (query) => ({ matches: query === '(any-pointer: coarse)' }),
  };
  assert.equal(isAndroid(tabS8ArmKeyboard), true);
  // Un vero PC Linux x86_64 (anche con touchscreen) e ChromeOS NON diventano Android.
  const linuxTouchLaptop = {
    navigator: {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/157.0.0.0 Safari/537.36',
      userAgentData: { platform: 'Linux', mobile: false },
      platform: 'Linux x86_64',
      maxTouchPoints: 10,
    },
    matchMedia: (query) => ({ matches: query === '(any-pointer: coarse)' }),
  };
  assert.equal(isAndroid(linuxTouchLaptop), false);
  const chromebook = {
    navigator: {
      userAgent: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/157.0.0.0 Safari/537.36',
      userAgentData: { platform: 'Chrome OS', mobile: false },
      maxTouchPoints: 10,
    },
    matchMedia: () => ({ matches: true }),
  };
  assert.equal(isAndroid(chromebook), false);
  // Un vero desktop Windows con touchscreen NON diventa "mobile".
  const windowsTouch = {
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
      userAgentData: { platform: 'Windows', mobile: false },
      maxTouchPoints: 10,
    },
    matchMedia: () => ({ matches: false }),
  };
  assert.equal(isAndroid(windowsTouch), false);
  assert.equal(isMobileDevice(windowsTouch), false);
});

it('native decoder staging also counts toward the preview budget', () => {
 // WAVs measured with Chromium RSS: the native decoder costs more than the
 // final 3/8 kHz Float32 buffer retained by WaveSurfer.
 assert.equal(shouldUseNativePreview({sizeBytes:100*1024*1024,durationSeconds:594},desktop),true);
 assert.equal(shouldUseNativePreview({sizeBytes:25*1024*1024,durationSeconds:149},iPad),true);
});
