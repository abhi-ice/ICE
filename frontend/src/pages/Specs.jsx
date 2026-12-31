import { useEffect, useState } from "react";
import api from "../lib/api";
import { useProjects } from "../lib/projects";
import { Plus, FileUp, BookOpen, FileText } from "lucide-react";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "../components/ui/dialog";
import { toast } from "../components/ui/sonner";
import { useRolePermissions } from "../lib/rolePermissions";
import { confirmAction } from "../lib/confirmAction";
// Plain server reason, without the quotation marks JSON.stringify added
// (regression 12/31/2026).
import { serverReason } from "../lib/serverReason";
import FieldLabel from "../components/forms/FieldLabel";
import SpecViewer from "../components/specs/SpecViewer";

export default function Specs() {
  // 2026-11-30 -- a project's drawings and specifications are set up by the
  // office: New and Upload PDF only for admin / project manager.
  const perms = useRolePermissions();
  const { activeId, projects } = useProjects();
  const [list, setList] = useState([]);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: "", revision_label: "" });
  const [uploadFor, setUploadFor] = useState(null);
  const [pdfFile, setPdfFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [openSpec, setOpenSpec] = useState(null);
  const [sections, setSections] = useState([]);
  const [viewSpec, setViewSpec] = useState(null); // pt.76: in-app PDF viewer
  const project = projects.find((p) => p.id === activeId);

  const load = () => activeId && api.get(`/projects/${activeId}/specs`).then(({ data }) => setList(data));
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [activeId]);

  const create = async () => {
    try {
      await api.post("/specs", { project_id: activeId, name: form.name, revision_label: form.revision_label || null });
      toast.success("Spec created");
      setOpen(false);
      setForm({ name: "", revision_label: "" });
      load();
    } catch (e) {
      toast.error(e.response?.data?.detail || "Failed");
    }
  };

  const upload = async () => {
    if (!pdfFile || !uploadFor) return;
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", pdfFile);
      const { data } = await api.post(`/specs/${uploadFor.id}/upload`, fd);
      toast.success("PDF queued for ingestion (sections + division detection runs in background)");
      setUploadFor(null);
      setPdfFile(null);
      // poll for completion every 1.5s up to 15s
      let tries = 0;
      const poll = setInterval(async () => {
        tries += 1;
        const { data: s } = await api.get(`/projects/${activeId}/specs`);
        const found = s.find((x) => x.id === uploadFor.id);
        if (found && found.processing_status !== "processing" && found.processing_status !== "pending") {
          toast.success(`Ingest complete — ${found.total_sections} sections detected`);
          clearInterval(poll);
          load();
        } else if (tries > 10) clearInterval(poll);
      }, 1500);
      load();
    } catch (e) {
      toast.error(serverReason(e, "The specification could not be uploaded."));
    } finally {
      setBusy(false);
    }
  };

  // 12/31/2026 -- an admin, project manager or project executive may delete
  // a specification. The server keeps it (and its file) so an administrator
  // can restore it.
  const remove = async (s) => {
    const ok = await confirmAction({
      title: "Delete specification",
      message: "Delete this specification? It will be removed from the project for everyone. Your administrator can restore it if needed.",
      confirmText: "Delete specification",
      icon: "trash",
    });
    if (!ok) return;
    try {
      await api.delete(`/specs/${s.id}`);
      toast.success("Specification deleted");
      if (openSpec?.id === s.id) setOpenSpec(null);
      if (viewSpec?.id === s.id) setViewSpec(null);
      load();
    } catch (e) {
      toast.error(e.response?.data?.detail || "Could not delete the specification.");
    }
  };

  const openSections = async (s) => {
    setOpenSpec(s);
    const { data } = await api.get(`/specs/${s.id}/sections`);
    setSections(data);
  };

  return (
    <div data-testid="specs-page" className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="wrap-anywhere">
          <h1 className="text-2xl font-semibold tracking-tight">Specifications</h1>
          <p className="text-sm text-slate-500 wrap-anywhere">{project?.name}</p>
        </div>
        {perms.isManager && (<Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>
            {/* pt.40: primary sbtn, no Plus icon. */}
            <button data-testid="new-spec" className="sbtn sbtn-sm sbtn-primary shrink-0">New spec</button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader><DialogTitle>New spec</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div>
                <FieldLabel required className="field-label">Name</FieldLabel>
                <input data-testid="spec-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="w-full h-9 px-3 rounded border border-slate-200" />
              </div>
              <div>
                <FieldLabel optional className="field-label">Revision label</FieldLabel>
                <input value={form.revision_label} onChange={(e) => setForm({ ...form, revision_label: e.target.value })} className="w-full h-9 px-3 rounded border border-slate-200" placeholder="100% CD / Addendum 2 / ..." />
              </div>
              <Button data-testid="spec-create" onClick={create} disabled={!form.name} className="bg-blue-600 hover:bg-blue-700">Create</Button>
            </div>
          </DialogContent>
        </Dialog>)}
      </div>

      <div className="surface overflow-hidden">
        {/* crud-list-table-wrap: compact cards on phones (Name headline;
            Revision/Status meta; Pages/Sections hidden; the PDF/section action
            links on their own line). Inert >=768px -> desktop byte-identical. */}
        <div className="crud-list-table-wrap">
        <table className="dense-table">
          <thead><tr><th>Name</th><th>Revision</th><th>Pages</th><th>Sections</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {list.map((s) => (
              <tr key={s.id} data-testid={`spec-row-${s.id}`}>
                <td className="col-primary" data-label="Name">{s.name}</td>
                <td data-label="Revision">{s.revision_label || "—"}</td>
                <td className="tabular-nums col-hide-m" data-label="Pages">{s.pdf_page_count || "—"}</td>
                <td className="tabular-nums col-hide-m" data-label="Sections">{s.total_sections}</td>
                <td data-label="Status">
                  <span className={`pill ${s.processing_status === "complete" ? "pill-green" : s.processing_status === "processing" ? "pill-amber" : s.processing_status === "failed" ? "pill-red" : "pill-slate"}`}>
                    {s.processing_status}
                  </span>
                </td>
                <td className="text-right space-x-2 col-fullwidth" data-label="Actions">
                  {s.pdf_page_count > 0 && (
                    <button data-testid={`view-spec-pdf-${s.id}`} onClick={() => setViewSpec(s)} className="text-xs text-blue-600 hover:underline inline-flex items-center gap-1"><FileText className="h-3 w-3" /> View PDF</button>
                  )}
                  {perms.isManager && (<button data-testid={`upload-spec-${s.id}`} onClick={() => setUploadFor(s)} className="text-xs text-blue-600 hover:underline inline-flex items-center gap-1"><FileUp className="h-3 w-3" /> Upload PDF</button>)}
                  {s.total_sections > 0 && (
                    <button data-testid={`open-spec-${s.id}`} onClick={() => openSections(s)} className="text-xs text-blue-600 hover:underline inline-flex items-center gap-1"><BookOpen className="h-3 w-3" /> Open sections</button>
                  )}
                  {perms.isManager && (<button data-testid={`delete-spec-${s.id}`} onClick={() => remove(s)} className="text-xs text-red-600 hover:underline inline-flex items-center gap-1">Delete</button>)}
                </td>
              </tr>
            ))}
            {!list.length && <tr><td colSpan="6" className="text-center py-6 text-sm text-slate-500">No specs yet. Create one and upload a PDF for MasterFormat division/section detection.</td></tr>}
          </tbody>
        </table>
        </div>
      </div>

      <Dialog open={!!uploadFor} onOpenChange={(o) => !o && setUploadFor(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Upload PDF — {uploadFor?.name}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <input data-testid="spec-file" type="file" accept=".pdf" onChange={(e) => setPdfFile(e.target.files[0])} />
            <div className="text-xs text-slate-500">pdfplumber + MasterFormat (DIVISION / SECTION / PART) extraction → searchable sections the AI copilot cites. After ingest, the full PDF is viewable in-app via “View PDF”. Up to 250&nbsp;MB.</div>
            <Button data-testid="spec-upload" onClick={upload} disabled={!pdfFile || busy} className="bg-blue-600 hover:bg-blue-700">
              {busy ? "Uploading…" : "Upload & ingest"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!openSpec} onOpenChange={(o) => !o && setOpenSpec(null)}>
        <DialogContent className="max-w-3xl max-h-[80vh] flex flex-col">
          <DialogHeader>
            <DialogTitle>Sections — {openSpec?.name}</DialogTitle>
          </DialogHeader>
          <div className="overflow-y-auto scrollbar-soft flex-1 space-y-3 pr-1">
            {sections.map((sec) => (
              <div key={sec.id} className="border border-slate-200 rounded p-3" data-testid={`spec-section-${sec.section_code}`}>
                <div className="flex items-center gap-2">
                  <span className="spec-citation">{sec.section_code}</span>
                  <span className="font-medium">{sec.section_title}</span>
                  <span className="ml-auto text-xs text-slate-400">p.{sec.page_start}{sec.page_end !== sec.page_start ? `-${sec.page_end}` : ""}</span>
                </div>
                {sec.text_content && (
                  <pre className="text-xs text-slate-600 mt-2 whitespace-pre-wrap max-h-40 overflow-y-auto">{sec.text_content.slice(0, 1500)}{sec.text_content.length > 1500 ? "…" : ""}</pre>
                )}
              </div>
            ))}
            {!sections.length && <div className="text-sm text-slate-500">No sections detected.</div>}
          </div>
        </DialogContent>
      </Dialog>

      {viewSpec && <SpecViewer spec={viewSpec} onClose={() => setViewSpec(null)} />}
    </div>
  );
}
