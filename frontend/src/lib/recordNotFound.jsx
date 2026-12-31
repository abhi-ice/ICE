// Shared "record could not be found" state for detail pages
// (regression 12/31/2026: a detail page for a record that does not exist,
// or that belongs to another company, stayed on "Loading..." forever,
// because a failed load left the record empty and an empty record was
// drawn as the loading text).
//
// USAGE in a detail page:
//   const [loadFailed, setLoadFailed] = useState(false);
//   ...load: on success setLoadFailed(false); in catch setLoadFailed(true)
//   if (!record) return loadFailed
//     ? <RecordNotFound to="/delays" label="Delays" />
//     : <div>Loading...</div>;
//
// Only the empty-record case shows this: a later refresh that fails while
// a record is already on screen keeps the record (the pop-up still says why).
// `onBack` is for a detail view drawn inside its list page (no own route).
import BackButton from "../components/BackButton";
import { toast } from "../components/ui/sonner";

export const RECORD_NOT_FOUND_TEXT =
  "This record could not be found. It may have been deleted, or you may not have access.";

export default function RecordNotFound({ to, label, onBack, testid = "record-not-found" }) {
  return (
    <div data-testid={testid} className="p-4 space-y-3">
      <div className="text-sm text-slate-700">{RECORD_NOT_FOUND_TEXT}</div>
      <BackButton to={to} label={label} onClick={onBack} />
    </div>
  );
}

// What a detail page's load failure should say in a pop-up
// (regression 12/31/2026: "Gating entity not found" / "Schedule diff not
// found" popped up beside the plain not-found message).
//  - not found or no access (404 / 403) with nothing on screen: no pop-up,
//    the page itself shows RECORD_NOT_FOUND_TEXT;
//  - the same while a record is already on screen (a refresh): the plain
//    not-found sentence;
//  - no answer from the server: a plain connection message;
//  - anything else: a plain "could not be loaded" message (never the
//    server's internal wording).
export function loadFailureText(e, hasRecord = false) {
  const status = e?.response?.status;
  if (status === 404 || status === 403) return hasRecord ? RECORD_NOT_FOUND_TEXT : null;
  if (!e?.response) return "Could not reach the server. Check your connection and try again.";
  return "This record could not be loaded. Please try again.";
}

/** Show loadFailureText(e, hasRecord) as an error pop-up, if there is one. */
export function toastLoadFailure(e, hasRecord = false) {
  const text = loadFailureText(e, hasRecord);
  if (text) toast.error(text);
}
