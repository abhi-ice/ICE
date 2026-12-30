// The server's own plain reason for a refusal, for a page's error message
// (regression 12/23/2026 and 12/30/2026: several pages showed only "Save
// failed" or "Export failed" when the server had said why).
//
// The server answers a refusal as {detail: "<plain sentence>"}; a form
// check can answer {detail: [{msg: ...}]}; a few answer {detail: {message}}.
// A file download (responseType "blob" or "arraybuffer") gets that same
// answer as a file, so it has to be read back as text first: use
// serverReasonAsync for those.

function fromDetail(detail) {
  if (typeof detail === "string") return detail.trim();
  if (Array.isArray(detail)) {
    const msgs = detail
      .map((d) => (typeof d === "string" ? d : (d?.msg || d?.message || "")))
      .map((m) => String(m || "").trim())
      .filter(Boolean);
    return msgs.join(" ");
  }
  if (detail && typeof detail === "object") {
    const m = detail.message || detail.reason || detail.error || detail.detail;
    return typeof m === "string" ? m.trim() : "";
  }
  return "";
}

function fromBody(data) {
  if (!data) return "";
  if (typeof data === "string") {
    const s = data.trim();
    if (!s) return "";
    if (s.startsWith("{") || s.startsWith("[")) {
      try { return fromBody(JSON.parse(s)); } catch { return ""; }
    }
    // An HTML error page or other raw text is not a reason to show.
    return "";
  }
  if (typeof data === "object") {
    return fromDetail(data.detail) || (typeof data.message === "string" ? data.message.trim() : "");
  }
  return "";
}

const NO_CONNECTION = "Could not reach the server. Check your connection and try again.";

/** The server's plain reason, or `fallback` when it gave none. */
export function serverReason(err, fallback) {
  const r = err?.response;
  if (!r) {
    if (err?.code === "ERR_CANCELED" || err?.name === "CanceledError") return fallback;
    // Only a real network failure is a connection problem; any other
    // error without a server answer uses the page's own message.
    const network = err && (err.code === "ERR_NETWORK" || err.code === "ECONNABORTED"
      || (err.isAxiosError && err.request));
    return network ? NO_CONNECTION : fallback;
  }
  return fromBody(r.data) || fallback;
}

async function readBlobText(blob) {
  if (typeof blob?.text === "function") return blob.text();
  // Older browsers (and the test runner) have no Blob.text().
  return new Promise((resolve) => {
    try {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ""));
      fr.onerror = () => resolve("");
      fr.readAsText(blob);
    } catch { resolve(""); }
  });
}

/** Same as serverReason, for a request that asked for a file: reads the
 *  refusal back from the file body. */
export async function serverReasonAsync(err, fallback) {
  const data = err?.response?.data;
  try {
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      return fromBody(await readBlobText(data)) || fallback;
    }
    if (data instanceof ArrayBuffer) {
      return fromBody(new TextDecoder().decode(data)) || fallback;
    }
  } catch { return fallback; }
  return serverReason(err, fallback);
}
