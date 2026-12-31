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
