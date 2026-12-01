// Loads a stored photo's bytes for display.
//
// A report or photo page can ask for 100+ photos at once. Sending them all
// together overloads the server's storage connections and a few fail; before
// this helper a failed photo simply stayed blank. Now:
//   * at most a few load at a time;
//   * a photo that fails for a temporary reason (no answer, a server-side
//     error, or no reply within the time limit) is tried again shortly;
//   * a photo the user opened large goes to the front of the line;
//   * leaving the page (the caller's AbortSignal) drops its photos from the
//     line and stops any download in progress, so the next page never waits
//     behind photos nobody is looking at.

const MAX_AT_ONCE = 6;
const WAITS_MS = [800, 2000, 4500];
const TIME_LIMIT_MS = 30000;

let running = 0;
const waiting = [];

function nextInLine() {
  while (running < MAX_AT_ONCE && waiting.length) {
    const job = waiting.shift();
    running += 1;
    let done = false;
    const free = () => { if (!done) { done = true; running -= 1; nextInLine(); } };
    Promise.resolve().then(job.run).finally(free);
  }
}

function abortError() {
  const e = new Error("cancelled");
  e.name = "AbortError";
  return e;
}

function inTurn(fn, { signal, first } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const job = {
      run: () => Promise.resolve()
        .then(() => (signal?.aborted ? Promise.reject(abortError()) : fn()))
        .then(resolve, reject),
    };
    if (signal) {
      signal.addEventListener("abort", () => {
        const at = waiting.indexOf(job);
        if (at >= 0) { waiting.splice(at, 1); reject(abortError()); }
      }, { once: true });
    }
    if (first) waiting.unshift(job); else waiting.push(job);
    nextInLine();
  });
}

export function isCancelled(err) {
  return err?.name === "AbortError" || err?.name === "CanceledError" || err?.code === "ERR_CANCELED";
}

export function isTemporaryFailure(err) {
  if (isCancelled(err)) return false;
  const status = err?.response?.status ?? err?.status;
  if (status == null) return true;           // no answer at all (network, time limit)
  return status >= 500 || status === 429;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(abortError()); }, { once: true });
});

// fetchOnce() must return a Blob or throw. A refused or missing photo
// (403/404) and a cancelled one are not retried.
export async function loadPhotoBlob(fetchOnce, { waits = WAITS_MS, signal, first = false } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await inTurn(fetchOnce, { signal, first });
    } catch (err) {
      if (attempt >= waits.length || !isTemporaryFailure(err) || signal?.aborted) throw err;
      await sleep(waits[attempt], signal);
    }
  }
}

function loadStored(api, url, { signal, first = false, thumb = false } = {}) {
  return loadPhotoBlob(
    () => api.get(url, {
      responseType: "blob", timeout: TIME_LIMIT_MS, signal,
      ...(thumb ? { params: { size: "thumb" } } : {}),
    }).then((r) => r.data),
    { signal, first });
}

// GET /photos/{id}/file through the app's api client.
// opts: { signal, first, thumb } — first=true for a photo opened large;
// thumb=true for a small tile (a ~480px JPEG instead of the full photo).
export function loadPhotoFile(api, photoId, opts) {
  return loadStored(api, `/photos/${photoId}/file`, opts);
}

// Same for a photo still in the Photo tray.
export function loadTrayFile(api, trayId, opts) {
  return loadStored(api, `/photo-tray/${trayId}/file`, opts);
}

// True when this browser can show the image (for example Chrome, Edge and
// Firefox cannot show iPhone HEIC photos). Without a way to check, assume yes.
export async function canShow(blob) {
  if (typeof createImageBitmap !== "function") return true;
  try {
    const bmp = await createImageBitmap(blob);
    if (bmp && typeof bmp.close === "function") bmp.close();
    return true;
  } catch {
    return false;
  }
}

// The photo for an enlarged view: full size when this browser can show it,
// otherwise the small preview copy (always a JPEG). kind is "photo" or "tray".
export async function loadViewable(api, kind, id, { signal, first = true, check = canShow } = {}) {
  const load = kind === "tray" ? loadTrayFile : loadPhotoFile;
  const full = await load(api, id, { signal, first });
  if (await check(full)) return full;
  return load(api, id, { signal, first, thumb: true });
}

export function _resetForTests() { running = 0; waiting.length = 0; }
