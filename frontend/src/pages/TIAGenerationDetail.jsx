// Bucket C3c Phase 4 — TIA generation detail page. Shows the run record,
// counts, download log, and the three download buttons. Phase 5 wires
// privilege flag/unflag controls and access gating.
import { useEffect, useState } from "react";
import { useParams, Link } from "react-router-dom";
import { ChevronLeft, Download, ShieldAlert, ShieldOff, History } from "lucide-react";
import api from "../lib/api";
import { toast } from "../components/ui/sonner";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { getUser } from "../lib/auth";
// CPM Part G (2026-05-15) -- date_range columns rendered MM/DD/YYYY.
import { formatDateDisplay, formatDateTimeDisplay } from "../lib/dateUtil";
import { confirmAction } from "../lib/confirmAction";
import BackButton from "../components/BackButton";
import RecordNotFound, { RECORD_NOT_FOUND_TEXT } from "../lib/recordNotFound";
import { roleOf } from "../lib/rolePermissions";

// Mirrors the server download rule (backend tia_router _can_download):
// privileged work product (the default when the flag is missing) may be
// downloaded only by an admin or the person who generated it; once an
// admin unflags it, everyone on the project may download.
export function canDownloadTimeImpactAnalysis(doc, user) {
  if (!doc) return false;
  // Same test as the server: only a missing flag counts as privileged.
  if (doc.counsel_privileged_work_product !== undefined && !doc.counsel_privileged_work_product) return true;
  if (roleOf(user) === "admin") return true;
  return !!user?.id && doc.generated_by_user_id === user.id;
}

function humanize(code) {
  const t = String(code || "").replace(/_/g, " ").trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : "";
}

// Plain-language summary of the filters a generation used
// (was raw JSON, regression 12/30/2026).
export function describeTiaFilters(filters) {
  const f = filters || {};
  const parts = [];
  if (f.cause_class) parts.push(`Cause: ${humanize(f.cause_class)}`);
  if (f.zone_id) parts.push(`Zone: ${f.zone_id}`);
  if (f.gating_entity_id) parts.push("Limited to one gating item");
  Object.keys(f).forEach((k) => {
    if (["cause_class", "zone_id", "gating_entity_id"].includes(k)) return;
    const v = f[k];
    if (v === null || v === undefined || v === "") return;
    parts.push(`${humanize(k)}: ${typeof v === "object" ? "set" : v}`);
  });
  return parts.join(", ");
}

/** A person's name from the record's user_names map, else a plain fallback. */
export function personName(doc, userId) {
  const n = userId && doc?.user_names?.[userId];
  return n || "A team member";
}

export default function TIAGenerationDetail() {
  const { id } = useParams();
  const [doc, setDoc] = useState(null);
  const [loading, setLoading] = useState(true);
  const [unflagOpen, setUnflagOpen] = useState(false);
  const [unflagReason, setUnflagReason] = useState("");
  const [unflagBusy, setUnflagBusy] = useState(false);

  const me = getUser();
  const isAdmin = (me?.role || "").toLowerCase() === "admin";

  const load = () => {
    setLoading(true);
    api.get(`/tia/generations/${id}`)
      .then((r) => setDoc(r.data))
      .catch((e) => {
        // Not found: the page itself says so in plain words (RecordNotFound
        // below), so no pop-up with the server's wording (regression
        // 12/31/2026: "TIA generation not found").
        if (e.response?.status === 404) {
          if (doc) toast.error(RECORD_NOT_FOUND_TEXT);
          return;
        }
        const d = e.response?.data?.detail;
        toast.error(typeof d === "string" && d ? d : "Could not load this time impact analysis.");
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); /* eslint-disable-next-line */ }, [id]);

  const unflag = async () => {
    if (unflagReason.trim().length < 3) {
      toast.error("Reason is required (3+ chars)");
      return;
    }
    setUnflagBusy(true);
    try {
      await api.post(`/tia/generations/${id}/unflag-privilege`, { reason: unflagReason.trim() });
      toast.success("Privilege unflagged");
      setUnflagOpen(false);
      setUnflagReason("");
      load();
    } catch (e) {
      toast.error(e.response?.data?.detail || "Unflag failed");
    } finally { setUnflagBusy(false); }
  };

  const reflag = async () => {
    // pt.37: themed modal (was window.confirm). Not a delete, but
    // destructive in the sense that it tightens access — danger=false
    // gets the neutral icon and primary button instead of red.
    const ok = await confirmAction({
      title: "Mark this time impact analysis as privileged again?",
      message: "Downloads will be restricted to the generator and admins again.",
      confirmText: "Reflag as privileged",
      danger: false,
    });
    if (!ok) return;
    try {
      await api.post(`/tia/generations/${id}/reflag-privilege`);
      toast.success("Privilege reflagged");
      load();
    } catch (e) {
      toast.error(e.response?.data?.detail || "Reflag failed");
    }
  };

  const download = async (kind) => {
    try {
      const r = await api.get(`/tia/generations/${id}/${kind}`, { responseType: "blob" });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement("a");
      a.href = url;
      const ext = kind === "word" ? "docx" : kind;
      a.download = `tia_${id.slice(0, 8)}.${ext}`;
      a.click();
      URL.revokeObjectURL(url);
      load();  // refresh download_log
    } catch (e) {
      const status = e.response?.status;
      if (status === 403) toast.error("Privileged — admin must unflag before this can be downloaded.");
      else toast.error(e.response?.data?.detail || "Download failed");
    }
  };

  if (loading) return <div className="text-sm text-slate-500">Loading…</div>;
  if (!doc) return <RecordNotFound to="/tia/history" label="History" />;
  // The server treats a missing flag as privileged (older records).
  const privileged = doc.counsel_privileged_work_product === undefined || !!doc.counsel_privileged_work_product;

  return (
    /* pt.36: dropped p-6 -- AppLayout main already pads p-6. */
    <div data-testid="tia-detail">
      {/* pt.37: Option E back-button pill. */}
      <div className="mb-3"><BackButton to="/tia/history" label="History" /></div>
      <header className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-semibold text-slate-800">Time impact analysis detail</h1>
        <div className="flex items-center gap-2">
          {privileged
            ? <span className="inline-flex items-center gap-1 text-xs text-amber-700 bg-amber-100 px-2 py-1 rounded"><ShieldAlert className="h-3 w-3" /> Privileged work product</span>
            : <span className="inline-flex items-center gap-1 text-xs text-slate-500 bg-slate-100 px-2 py-1 rounded"><ShieldOff className="h-3 w-3" /> Open</span>}
          {isAdmin && privileged && (
            <button data-testid="tia-unflag-privilege" onClick={() => setUnflagOpen(true)}
              className="h-7 px-2 rounded bg-rose-600 text-white text-xs hover:bg-rose-700 inline-flex items-center gap-1">
              <ShieldOff className="h-3 w-3" /> Unflag privilege
            </button>
          )}
          {isAdmin && !privileged && (
            <button data-testid="tia-reflag-privilege" onClick={reflag}
              className="h-7 px-2 rounded bg-amber-600 text-white text-xs hover:bg-amber-700 inline-flex items-center gap-1">
              <ShieldAlert className="h-3 w-3" /> Reflag privilege
            </button>
          )}
        </div>
      </header>

      {!privileged && doc.privilege_unflagged_at && (
        <div className="bg-slate-50 border-l-4 border-slate-400 p-3 rounded mb-4 text-xs text-slate-600">
          Privilege unflagged on <strong>{formatDateTimeDisplay(doc.privilege_unflagged_at)}</strong>
          {doc.privilege_unflagged_by && <> by <strong>{personName(doc, doc.privilege_unflagged_by)}</strong></>}
          {doc.privilege_unflag_reason && <>. Reason: <em>"{doc.privilege_unflag_reason}"</em></>}
        </div>
      )}

      <Dialog open={unflagOpen} onOpenChange={setUnflagOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Unflag counsel privilege</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-slate-700">
              Unflagging removes the access restriction on this time impact analysis. <strong>All project members will be able to download
              the data file (JSON), the Word document and the evidence list (PDF).</strong>
            </p>
            <p className="text-amber-700 bg-amber-50 border border-amber-200 rounded p-2 text-xs">
              This is a deliberate action. The unflag event (who, when, why) is captured on the row forever and in the audit log.
              You can reflag later, but past downloads can't be reversed.
            </p>
            <div>
              <label className="text-xs text-slate-500">Reason (required)</label>
              <textarea data-testid="tia-unflag-reason" rows={3} value={unflagReason} onChange={(e) => setUnflagReason(e.target.value)}
                placeholder="e.g. shared with sub for change-order negotiation per counsel approval 05/06/2026"
                className="block w-full px-2 py-1 rounded border border-slate-300 text-sm" />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setUnflagOpen(false)} className="h-9 px-3 rounded bg-slate-200 text-slate-700 text-sm hover:bg-slate-300">Cancel</button>
              <button data-testid="tia-unflag-confirm" onClick={unflag} disabled={unflagBusy}
                className="h-9 px-3 rounded bg-rose-600 text-white text-sm hover:bg-rose-700 disabled:opacity-50">
                {unflagBusy ? "Unflagging…" : "Confirm unflag"}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <div className="bg-white border border-slate-200 rounded p-4 mb-4 space-y-2 text-sm">
        <div><span className="text-slate-500 text-xs">Generated:</span> {formatDateTimeDisplay(doc.generated_at)}</div>
        <div><span className="text-slate-500 text-xs">Date range:</span> {formatDateDisplay(doc.date_range_start)} → {formatDateDisplay(doc.date_range_end)}</div>
        <div><span className="text-slate-500 text-xs">Status:</span> {doc.status}</div>
        {doc.error && <div className="text-rose-600 text-xs">{doc.error}</div>}
        {Object.keys(doc.filters_applied || {}).length > 0 && (
          <div><span className="text-slate-500 text-xs">Filters:</span> <span className="text-xs" data-testid="tia-detail-filters">{describeTiaFilters(doc.filters_applied)}</span></div>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 gap-2 mb-4">
        <Stat n={doc.delay_events_count} label="Delays" />
        <Stat n={doc.mitigations_count} label="Mitigations" />
        <Stat n={doc.coordination_events_count} label="Coordination" />
        <Stat n={doc.photos_evidentiary_count} label="Evidentiary photos" />
        <Stat n={doc.schedule_diffs_count} label="Schedule comparisons" />
        <Stat n={doc.total_evidence_items} label="Total evidence items" />
      </div>

      {doc.status === "complete" && !canDownloadTimeImpactAnalysis(doc, me) && (
        <div className="bg-white border border-slate-200 rounded p-4 mb-4" data-testid="tia-detail-download-refused">
          <h2 className="text-sm font-medium text-slate-700 mb-1">Downloads</h2>
          <p className="text-xs text-slate-600">
            This analysis is marked as privileged work product. Only the person who generated it
            or an admin can download it. Ask an admin to remove the privilege flag if you need a copy.
          </p>
        </div>
      )}

      {doc.status === "complete" && canDownloadTimeImpactAnalysis(doc, me) && (
        <div className="bg-white border border-slate-200 rounded p-4 mb-4">
          <h2 className="text-sm font-medium text-slate-700 mb-3">Downloads</h2>
          <div className="flex items-center gap-2 flex-wrap">
            <button data-testid="tia-detail-download-json" onClick={() => download("json")}
              className="h-9 px-3 rounded bg-slate-700 text-white text-sm hover:bg-slate-800 inline-flex items-center gap-1">
              <Download className="h-3.5 w-3.5" /> {TIA_DOWNLOAD_LABELS.json}
            </button>
            <button data-testid="tia-detail-download-word" onClick={() => download("word")}
              className="h-9 px-3 rounded bg-blue-600 text-white text-sm hover:bg-blue-700 inline-flex items-center gap-1">
              <Download className="h-3.5 w-3.5" /> {TIA_DOWNLOAD_LABELS.word}
            </button>
            <button data-testid="tia-detail-download-pdf" onClick={() => download("pdf")}
              className="h-9 px-3 rounded bg-rose-600 text-white text-sm hover:bg-rose-700 inline-flex items-center gap-1">
              <Download className="h-3.5 w-3.5" /> {TIA_DOWNLOAD_LABELS.pdf}
            </button>
          </div>
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded p-4">
        <h2 className="text-sm font-medium text-slate-700 mb-3 flex items-center gap-1">
          <History className="h-4 w-4" /> Download log ({(doc.download_log || []).length})
        </h2>
        {!(doc.download_log || []).length ? (
          <div className="text-xs text-slate-400">No downloads yet.</div>
        ) : (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-500">
                <th className="text-left p-1">When</th>
                <th className="text-left p-1">Format</th>
                <th className="text-left p-1">By</th>
                <th className="text-left p-1">Privilege at download</th>
              </tr>
            </thead>
            <tbody>
              {(doc.download_log || []).slice().reverse().map((d, i) => (
                <tr key={i} data-testid={`download-log-${i}`}>
                  <td className="p-1">{formatDateTimeDisplay(d.downloaded_at)}</td>
                  <td className="p-1">{tiaDownloadFormatLabel(d.format)}</td>
                  <td className="p-1 text-xs">{personName(doc, d.downloaded_by_user_id)}</td>
                  <td className="p-1">{d.privilege_state_at_download ? "privileged" : "open"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// Regression 12/31/2026: plain names for the three downloads, used on
// the buttons and in the download log. An unknown stored format still
// shows as stored.
export const TIA_DOWNLOAD_LABELS = {
  json: "Data file (JSON)",
  word: "Word document",
  docx: "Word document",
  pdf: "Evidence list (PDF)",
};
export function tiaDownloadFormatLabel(format) {
  const k = String(format || "").trim().toLowerCase();
  return TIA_DOWNLOAD_LABELS[k] || String(format || "—").toUpperCase();
}

function Stat({ n, label }) {
  return (
    <div className="bg-white border border-slate-200 rounded p-3">
      <div className="text-2xl font-semibold text-slate-800">{n ?? 0}</div>
      <div className="text-xs text-slate-500">{label}</div>
    </div>
  );
}
