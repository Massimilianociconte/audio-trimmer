/**
 * Pulizia cache PWA + reset duro dell'app.
 * Serve quando un tablet resta inchiodato a un bundle vecchio o a un wasm
 * tronco in cache: svuota precache + cache wasm di QUESTA app (preservando
 * eventuali altre app sullo stesso dominio, es. altre GitHub Pages), deregistra
 * solo il proprio SW e ricarica con query anti-cache.
 * I progetti IndexedDB NON vengono toccati (solo su conferma esplicita).
 */

function currentAppScope() {
  try {
    const href = globalThis.window?.location?.href;
    if (!href || !/^https?:\/\//i.test(href)) {
      return '';
    }
    return new URL('./', href).href;
  } catch {
    return '';
  }
}

function isOwnPrecacheKey(key, appScope) {
  if (!key.startsWith('workbox-precache')) {
    return false;
  }
  if (!appScope) {
    return true;
  }
  // Le cache Workbox includono lo scope completo (es. workbox-precache-v2-https://host/app/).
  // Se la chiave contiene un altro URL assoluto, appartiene a un'altra app sullo stesso origin.
  const embeddedUrl = key.match(/https?:\/\/.*$/i)?.[0];
  if (!embeddedUrl) {
    return true;
  }
  return embeddedUrl === appScope || embeddedUrl.startsWith(appScope);
}

export async function hardResetApp({ includeProjects = false } = {}) {
  const errors = [];
  const appScope = currentAppScope();
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => isOwnPrecacheKey(key, appScope) || key.includes('ffmpeg-wasm'))
        .map((key) => caches.delete(key).catch(() => false)),
    );
  } catch (error) {
    errors.push(error);
  }
  if (includeProjects) {
    try {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase('audio-cutter-db');
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
        request.onblocked = () => resolve();
      });
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    const registrations = await navigator.serviceWorker?.getRegistrations?.() ?? [];
    await Promise.all(
      registrations
        .filter((registration) => !appScope || !registration?.scope || registration.scope === appScope)
        .map((registration) => registration.unregister().catch(() => false)),
    );
  } catch (error) {
    errors.push(error);
  }
  try {
    window.location.href = `./?reset=${Date.now()}`;
  } catch (error) {
    errors.push(error);
  }
  return errors;
}
