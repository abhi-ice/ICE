// Knowledge base — search past RFIs/work-items/lessons; ingest historical
// records to bootstrap the corpus. Master prompt §6 (RAG).
import { useEffect, useState } from "react";
import { BookOpen, Sparkles, Search, Pencil, Trash2 } from "lucide-react";
import api from "../lib/api";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "../components/ui/dialog";
import { toast } from "../components/ui/sonner";
import { useRolePermissions } from "../lib/rolePermissions";
import { serverReason } from "../lib/serverReason";
import { formatDateDisplay, localISODate } from "../lib/dateUtil";
import { confirmAction } from "../lib/confirmAction";
import { canChangeAuthoredRecord, changedFields } from "../lib/authorOrManager";

/** Edit form values for an entry (tags as one comma-separated line). */
export function kbEditForm(entry) {
  return {
    title: entry?.title || "",
    body: entry?.body || "",
    tags: (Array.isArray(entry?.tags) ? entry.tags : []).join(", "),
  };
}

/** What an edit sends: only the changed fields, tags as a list. */
export function kbEditPayload(entry, form) {
  const after = {
    title: (form.title || "").trim(),
    body: form.body || "",
    tags: (form.tags || "").split(",").map((t) => t.trim()).filter(Boolean),
  };
  return changedFields({ ...entry, tags: entry?.tags || [] }, after);
}

const SOURCE_LABEL = {
  rfi: "RFI", work_item: "Field issue", lesson: "Lesson learned",
  submittal: "Submittal", manual: "Other note",
};

const SOURCE_PILL = {
  rfi: "pill-blue", work_item: "pill-amber", lesson: "pill-green",
  submittal: "pill-purple", manual: "pill-slate",
};

export default function KnowledgeBase() {
  const [list, setList] = useState([]);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ title: "", body: "", tags: "", source_kind: "lesson" });
  // Server rules (iter7_router): a new entry is refused for the viewer;
  // bringing in past records is for an admin, project manager or project
  // executive only. Buttons a role cannot use are not shown.
  const { canAddKnowledgeBaseEntry: canAdd, canImportKnowledgeBaseHistory: canImport, user } = useRolePermissions();
  // Edit and delete (12/31/2026): the person who added the entry or a
  // manager; viewers never.
  const [editing, setEditing] = useState(null);
  const [editForm, setEditForm] = useState(kbEditForm(null));
  const [saving, setSaving] = useState(false);
  const canChange = (entry) => canChangeAuthoredRecord(entry, "created_by", user);

  const refresh = async () => {
    const path = q ? `/kb/entries?q=${encodeURIComponent(q)}` : "/kb/entries?limit=80";
    const { data } = await api.get(path);
    setList(data);
  };
  useEffect(() => { refresh(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const ingest = async () => {
    setBusy(true);
    try {
      const { data } = await api.post("/kb/ingest-historical");
      const n = Number(data?.ingested) || 0;
      toast.success(n === 1 ? "Added 1 past record to the knowledge base" : `Added ${n} past records to the knowledge base`);
      refresh();
    } catch (e) { toast.error(serverReason(e, "Past records could not be added. Try again.")); }
    finally { setBusy(false); }
  };

  const create = async () => {
    try {
      await api.post("/kb/entries", {
        ...form,
        tags: form.tags.split(",").map((t) => t.trim()).filter(Boolean),
      });
      toast.success("Knowledge base entry saved");
      setOpen(false);
      setForm({ title: "", body: "", tags: "", source_kind: "lesson" });
      refresh();
    } catch (e) { toast.error(serverReason(e, "The entry was not saved. Try again.")); }
  };

  const startEdit = (entry) => { setEditing(entry); setEditForm(kbEditForm(entry)); };

  const saveEdit = async () => {
    if (!editing) return;
    const body = kbEditPayload(editing, editForm);
    if (!Object.keys(body).length) { setEditing(null); return; }
    setSaving(true);
    try {
      await api.patch(`/kb/entries/${editing.id}`, body);
      toast.success("Knowledge base entry saved");
      setEditing(null);
      refresh();
    } catch (e) { toast.error(serverReason(e, "The changes were not saved. Try again.")); }
    finally { setSaving(false); }
  };

  const remove = async (entry) => {
    const title = String(entry.title || "").slice(0, 200);
    const ok = await confirmAction({
      title: "Delete knowledge base entry?",
      message: title
        ? `"${title}" will be removed from the knowledge base and from search.`
        : "This entry will be removed from the knowledge base and from search.",
      confirmText: "Delete entry",
    });
    if (!ok) return;
    try {
      await api.delete(`/kb/entries/${entry.id}`);
      toast.success("Knowledge base entry deleted");
      refresh();
    } catch (e) { toast.error(serverReason(e, "The entry was not deleted. Try again.")); }
  };

  return (
    <div data-testid="kb-page" className="space-y-4">
      {/* Wraps below desktop width so the buttons drop below the title
          instead of being cut off. lg and up keeps the old no-wrap row. */}
      <div className="flex flex-wrap items-center justify-between gap-2 lg:flex-nowrap lg:gap-0">
        <div>
          <div className="flex items-center gap-2">
            <BookOpen className="h-5 w-5 text-blue-600" />
            <h1 className="text-2xl font-semibold tracking-tight">Knowledge base</h1>
          </div>
          <p className="text-sm text-slate-500 page-desc">Past resolutions, lessons learned, and answered RFIs. Cited by AI agents in every recommendation.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 lg:flex-nowrap">
          {canImport && (
          <Button data-testid="kb-ingest" onClick={ingest} disabled={busy} variant="outline" className="gap-1"
            title="Add answered RFIs, resolved field issues and approved submittals to the knowledge base">
            <Sparkles className="h-4 w-4" /> {busy ? "Adding past records…" : "Add past records"}
          </Button>
          )}
          {canAdd && (
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              {/* pt.40: primary sbtn, no Plus icon. */}
              <button data-testid="kb-new" className="sbtn sbtn-sm sbtn-primary">New entry</button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader><DialogTitle>New knowledge base entry</DialogTitle></DialogHeader>
              <div className="space-y-3">
                <input data-testid="kb-form-title" placeholder="Title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} className="w-full h-9 px-3 rounded border border-slate-200" />
                <textarea data-testid="kb-form-body" placeholder="Problem + resolution" value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} className="w-full h-32 p-2 rounded border border-slate-200 text-sm" />
                <input data-testid="kb-form-tags" placeholder="Tags, separated by commas" value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} className="w-full h-9 px-3 rounded border border-slate-200" />
                <select value={form.source_kind} onChange={(e) => setForm({ ...form, source_kind: e.target.value })} className="w-full h-9 px-2 rounded border border-slate-200 text-sm">
                  <option value="lesson">Lesson learned</option>
                  <option value="manual">Other note</option>
                </select>
                <Button data-testid="kb-form-save" onClick={create} disabled={!form.title || !form.body} className="bg-blue-600 hover:bg-blue-700">Save</Button>
              </div>
            </DialogContent>
          </Dialog>
          )}
        </div>
      </div>

      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
        <input
          data-testid="kb-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && refresh()}
          placeholder="Search past resolutions (e.g. 'concrete cure crack', 'IPS substitution', 'roof penetration RFI')…"
          className="w-full h-10 pl-9 pr-3 rounded border border-slate-200 text-sm"
        />
      </div>

      <Dialog open={!!editing} onOpenChange={(o) => { if (!o) setEditing(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Edit knowledge base entry</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <input data-testid="kb-edit-title" placeholder="Title" value={editForm.title} onChange={(e) => setEditForm({ ...editForm, title: e.target.value })} className="w-full h-9 px-3 rounded border border-slate-200" />
            <textarea data-testid="kb-edit-body" placeholder="Problem + resolution" value={editForm.body} onChange={(e) => setEditForm({ ...editForm, body: e.target.value })} className="w-full h-32 p-2 rounded border border-slate-200 text-sm" />
            <input data-testid="kb-edit-tags" placeholder="Tags, separated by commas" value={editForm.tags} onChange={(e) => setEditForm({ ...editForm, tags: e.target.value })} className="w-full h-9 px-3 rounded border border-slate-200" />
            <Button data-testid="kb-edit-save" onClick={saveEdit} disabled={saving || !editForm.title.trim()} className="bg-blue-600 hover:bg-blue-700">{saving ? "Saving…" : "Save"}</Button>
          </div>
        </DialogContent>
      </Dialog>

      <div className="space-y-2">
        {list.map((e) => (
          <div key={e.id} data-testid={`kb-row-${e.id}`} className="surface p-3">
            <div className="flex items-center gap-2 mb-1">
              <span className={`pill ${SOURCE_PILL[e.source_kind] || "pill-slate"} text-xs`}>{SOURCE_LABEL[e.source_kind] || (e.source_kind || "").replace(/_/g, " ")}</span>
              {e._score && <span className="pill pill-slate text-xs">match {(e._score * 100).toFixed(0)}%</span>}
              {(e.tags || []).map((t) => <span key={t} className="text-xs text-slate-500">#{t}</span>)}
              <span className="text-xs text-slate-400 ml-auto">{e.created_at ? formatDateDisplay(localISODate(new Date(e.created_at))) : ""}</span>
              {canChange(e) && (
                <>
                  <button type="button" data-testid={`kb-edit-${e.id}`} onClick={() => startEdit(e)}
                    className="p-1 text-slate-500 hover:text-slate-800" title="Edit entry" aria-label="Edit entry">
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" data-testid={`kb-delete-${e.id}`} onClick={() => remove(e)}
                    className="p-1 text-slate-500 hover:text-red-600" title="Delete entry" aria-label="Delete entry">
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </div>
            <div className="font-medium text-sm">{e.title}</div>
            <div className="text-xs text-slate-600 mt-1 whitespace-pre-wrap line-clamp-4">{e.body}</div>
          </div>
        ))}
        {!list.length && (
          <div className="text-center py-12 text-sm text-slate-500">
            No knowledge base entries yet.
            {canImport && <> Click <b>Add past records</b> to bring in answered RFIs and resolved field issues.</>}
          </div>
        )}
      </div>
    </div>
  );
}
