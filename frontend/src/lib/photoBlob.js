// Loads a stored photo's bytes for display.
//
// A report or photo page can ask for 100+ photos at once. Sending them all
// together overloads the server's storage connections and a few fail; before
// this helper a failed photo simply stayed blank. Now at most a few load at a
// time, and a photo that fails for a temporary reason (no answer, or a
// server-side error) is tried again after a short wait.

const MAX_AT_ONCE = 6;
const WAITS_MS = [800, 2000, 4500];

let running = 0;
const waiting = [];

function nextInLine() {
  while (running < MAX_AT_ONCE && waiting.length) {
    const job = waiting.shift();
    running += 1;
    job().finally(() => { running -= 1; nextInLine(); });
  }
}

function inTurn(fn) {
  return new Promise((resolve, reject) => {
    waiting.push(() => fn().then(resolve, reject));
    nextInLine();
  });
}

export function isTemporaryFailure(err) {
  const status = err?.response?.status ?? err?.status;
  if (status == null) return true;           // no answer at all (network)
  return status >= 500 || status === 429;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// fetchOnce() must return a Blob or throw. A refused or missing photo
// (403/404) is not retried.
export async function loadPhotoBlob(fetchOnce, { waits = WAITS_MS } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await inTurn(fetchOnce);
    } catch (err) {
      if (attempt >= waits.length || !isTemporaryFailure(err)) throw err;
      await sleep(waits[attempt]);
    }
  }
}

// The common case: GET /photos/{id}/file through the app's api client.
export function loadPhotoFile(api, photoId) {
  return loadPhotoBlob(() =>
    api.get(`/photos/${photoId}/file`, { responseType: "blob" }).then((r) => r.data));
}

export function _resetForTests() { running = 0; waiting.length = 0; }
