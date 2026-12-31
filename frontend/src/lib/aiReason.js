// The plain reason an AI action failed, for a page's error message
// (regression 12/31/2026: the polygon editor's "Suggest this room" showed
// "LLM: Anthropic auth failed: ANTHROPIC_API_KEY is not set ..." as is).
//
// - The server's shared "AI isn't available right now" answer
//   (code "ai_unavailable") is shown as the server wrote it.
// - A server failure (status 500 and up) or a reason that reads like an
//   internal error (setting names, library names, raw status codes) is
//   replaced by `unavailableText`.
// - Any other plain refusal (for example "Pick a drawing first") is shown
//   as the server wrote it, through serverReason.
import { serverReason } from "./serverReason";

export const AI_UNAVAILABLE_TEXT =
  "AI isn't available right now. Try again later.";

const TECHNICAL = /(^LLM:)|API_KEY|\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b|anthropic|openai|traceback|exception|\b(401|403|429|500|502|503|504)\b|unauthori[sz]ed|https?:\/\//i;

export function looksTechnical(text) {
  return TECHNICAL.test(String(text || ""));
}

export function aiReason(err, fallback, unavailableText = AI_UNAVAILABLE_TEXT) {
  const r = err?.response;
  const data = r?.data;
  if (data && typeof data === "object" && data.code === "ai_unavailable") {
    return serverReason(err, unavailableText);
  }
  const reason = serverReason(err, fallback);
  if (r && r.status >= 500) return unavailableText;
  if (reason !== fallback && looksTechnical(reason)) return unavailableText;
  return reason;
}
