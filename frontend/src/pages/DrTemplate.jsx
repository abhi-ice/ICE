// Feature Client DR Template Export (2026-05-20) -- per-project page
// for uploading the client's required daily-report template. The DR
// list page surfaces an "Upload DR Template" button that routes here.
// Admin or PM can upload / replace / remove; other roles can view the
// page state but the action buttons are disabled with a tooltip.
import { useEffect, useState } from "react";
import { Link, useParams, useNavigate } from "react-router-dom";
import { ChevronLeft, Upload, Trash2, FileSpreadsheet } from "lucide-react";
import api from "../lib/api";
import { toast } from "../components/ui/sonner";
import { getUser } from "../lib/auth";
import { confirmAction } from "../lib/confirmAction";
import BackButton from "../components/BackButton";
import RecordNotFound from "../lib/recordNotFound";
import { formatDateTimeDisplay } from "../lib/dateUtil";

const ADMIN_OR_PM = new Set(["admin", "pm"]);

// One page for every client template (2026-11-18): the daily report form and
// the two-week look-ahead form work the same way. The daily report keeps its
// original texts and test ids.
const KINDS = {
  dr: {
    endpoint: "dr-template", testid: "dr-template", back: "/daily-reports", backLabel: "Daily Reports",
    title: "Client Daily Report Template",
    intro: "Upload your client's daily report template. ICE will fill it with daily report data when you export.",
    removeTitle: "Remove the saved client daily report template?",
    help: "Upload your client's Excel daily report template. Supported format: .xlsx",
  },
  lookahead: {
    endpoint: "lookahead-template", testid: "lookahead-template", back: "/lookahead", backLabel: "Look-ahead",
    title: "Client Look-ahead Template",
    intro: "Upload your client's two-week look-ahead form. ICE fills it from the schedule when you export \"Client format\" on the Look-ahead page.",
    removeTitle: "Remove the saved client look-ahead template?",
    help: "Upload your client's Excel look-ahead form, blank or with an old period filled in. Supported format: .xlsx",
  },
};

export function LookaheadTemplate() {
  return <DrTemplate kind="lookahead" />;
}

export default function DrTemplate({ kind = "dr" }) {
  const K = KINDS[kind] || KINDS.dr;
  const { projectId } = useParams();
  const navigate = useNavigate();
  const userRole = (getUser()?.role || "").toLowerCase();
  const canManage = ADMIN_OR_PM.has(userRole);

  const [loading, setLoading] = useState(true);
  const [meta, setMeta] = useState(null);    // { present, file_name, uploaded_at, uploaded_by_name }
  const [busy, setBusy] = useState(false);
  // The project does not exist or belongs to another company: show the plain
  // not-found message with a Back link instead of the upload form
  // (regression 12/31/2026).
  const [notFound, setNotFound] = useState(false);

  const reload = async () => {
    try {
      setLoading(true);
      const { data } = await api.get(`/projects/${projectId}/${K.endpoint}`);
      setMeta(data);
      setNotFound(false);
    } catch (e) {
      const status = e.response?.status;
      if (status === 404 || status === 403) {
        setNotFound(true);
        setMeta(null);
        return;
      }
      const d = e.response?.data?.detail;
      toast.error(typeof d === "string" && d ? d : "Could not load the template details.");
      setMeta({ present: false });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { if (projectId) reload(); /* eslint-disable-next-line */ }, [projectId]);

  const onPick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";  // allow re-picking the same filename later
    if (!file) return;
    if (!canManage) {
      toast.error("Only project admins or PMs can upload a client template.");
      return;
    }
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (ext !== "xlsx") {
      toast.error("Only .xlsx templates are supported.");
      return;
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      await api.post(`/projects/${projectId}/${K.endpoint}`, fd, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      toast.success("Template saved.");
      await reload();
    } catch (err) {
      toast.error(err.response?.data?.detail || "Upload failed");
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async () => {
    if (!canManage) {
      toast.error("Only project admins or PMs can remove the template.");
      return;
    }
    // pt.37: themed modal (was window.confirm).
    const ok = await confirmAction({
      title: K.removeTitle,
      message: "Client-format exports will be disabled until a new one is uploaded.",
      confirmText: "Remove template",
      icon: "trash",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.delete(`/projects/${projectId}/${K.endpoint}`);
      toast.success("Template removed.");
      await reload();
    } catch (err) {
      toast.error(err.response?.data?.detail || "Remove failed");
    } finally {
      setBusy(false);
    }
  };

  const fmtDate = (iso) => {
    if (!iso) return "";
    return formatDateTimeDisplay(iso);
  };

  if (!loading && notFound) {
    return (
      <div data-testid={`${K.testid}-page`} className="max-w-3xl">
        <RecordNotFound to={K.back} label={K.backLabel} testid={`${K.testid}-not-found`} />
      </div>
    );
  }

  return (
    /* pt.36: dropped p-6 -- AppLayout main already pads p-6. Kept
       space-y-4 + max-w-3xl since those control inner layout. */
    <div data-testid={`${K.testid}-page`} className="space-y-4 max-w-3xl">
      {/* pt.37: Option E back-button pill. */}
      <BackButton to={K.back} label={K.backLabel} testid={`${K.testid}-back`} />

      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{K.title}</h1>
        <p className="text-sm text-muted-foreground page-desc">{K.intro}</p>
      </div>

      {!canManage && (
        <div className="rounded border border-amber-200 bg-amber-50 text-amber-900 px-3 py-2 text-sm"
          data-testid={`${K.testid}-readonly-banner`}>
          You can view the current template state below. Only project admins
          or PMs can upload, replace, or remove the template.
        </div>
      )}

      {loading ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : meta?.present ? (
        <div className="surface p-4 space-y-3" data-testid={`${K.testid}-info`}>
          <div className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5 text-blue-600" />
            <span className="font-medium" data-testid={`${K.testid}-filename`}>
              {meta.file_name}
            </span>
          </div>
          <div className="text-xs text-slate-600 space-y-1">
            <div>Uploaded: <span data-testid={`${K.testid}-uploaded-at`}>{fmtDate(meta.uploaded_at)}</span></div>
            <div>By: <span data-testid={`${K.testid}-uploaded-by`}>{meta.uploaded_by_name || "—"}</span></div>
          </div>
          <div className="flex flex-wrap gap-2 pt-2">
            <label
              className={`h-9 px-3 rounded text-sm inline-flex items-center gap-1 cursor-pointer ${canManage ? "bg-blue-600 text-white hover:bg-blue-700" : "bg-slate-100 text-slate-400 cursor-not-allowed"}`}
              title={canManage ? undefined : "Admin / PM only"}
              data-testid={`${K.testid}-replace-label`}>
              <Upload className="h-4 w-4" /> Replace Template
              <input type="file" accept=".xlsx" className="hidden"
                disabled={!canManage || busy}
                onChange={onPick}
                data-testid={`${K.testid}-replace-input`} />
            </label>
            <button onClick={onRemove}
              disabled={!canManage || busy}
              className="h-9 px-3 rounded border border-red-200 bg-white text-red-700 text-sm inline-flex items-center gap-1 hover:bg-red-50 disabled:opacity-50"
              title={canManage ? undefined : "Admin / PM only"}
              data-testid={`${K.testid}-remove`}>
              <Trash2 className="h-4 w-4" /> Remove Template
            </button>
          </div>
        </div>
      ) : (
        <div className="surface p-6 space-y-3 border-dashed" data-testid={`${K.testid}-empty`}>
          <div className="text-sm text-slate-700">
            No template uploaded yet for this project.
          </div>
          <label
            className={`h-12 px-4 rounded border-2 border-dashed flex items-center justify-center gap-2 text-sm font-medium cursor-pointer ${canManage ? "border-blue-300 text-blue-700 bg-blue-50 hover:bg-blue-100" : "border-slate-200 text-slate-400 cursor-not-allowed"}`}
            data-testid={`${K.testid}-upload-label`}>
            <Upload className="h-4 w-4" />
            {busy ? "Uploading…" : "Save Template"}
            <input type="file" accept=".xlsx" className="hidden"
              disabled={!canManage || busy}
              onChange={onPick}
              data-testid={`${K.testid}-upload-input`} />
          </label>
          <p className="text-xs text-slate-500">{K.help}</p>
        </div>
      )}
    </div>
  );
}
