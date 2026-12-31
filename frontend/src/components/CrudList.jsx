// Generic CRUD list — table + add/edit/delete dialogs.
// Used by every resource page (crews, people, equipment, certifications,
// rfis, deliveries, work-items, change-orders, locations, floors, delays,
// safety-events, qc-issues).
import { useEffect, useState } from "react";
import { Plus, Pencil, Trash2, X } from "lucide-react";
import api from "../lib/api";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "./ui/dialog";
import { toast } from "./ui/sonner";
import { confirmAction } from "../lib/confirmAction";
import { confirmRecordDelete, recordReportId } from "../lib/lockedRecordDelete";
import { canChangeLockedReport, LOCKED_CHANGE_REFUSED_TEXT } from "../lib/drPermissions";
import { singularTitle, inSentence } from "../lib/listLabels";
import { firstMissingRequired } from "../lib/requiredFields";
import { visibleFormFields } from "../lib/recordCloseOut";
import FormField from "./CrudFormField";
import { safeRow, safeCell, formValueText, valueAsText } from "../lib/displayValue";

// The stored value a form box starts from. `readKeys` lists other field
// names the server sends the same value under (an RFI's "question" comes
// back as "description", its "answer" as "response_text"), so an edit
// shows what is stored instead of an empty box (regression 12/31/2026).
// An object or list stored in a text field is shown as text.
export function storedFormValue(row, f) {
  if (!row) return undefined;
  let v = row[f.key];
  if (v == null && Array.isArray(f.readKeys)) {
    for (const k of f.readKeys) {
      if (row[k] != null) { v = row[k]; break; }
    }
  }
  return v == null ? v : formValueText(v);
}

/**
 * Props:
 *   title            display title
 *   listEndpoint     GET path returning array of records
 *   createEndpoint   POST path. If null, hides "Add" button.
 *   patchEndpoint    function (record) => path. If null, hides edit.
 *   deleteEndpoint   function (record) => path. If null, hides delete.
 *   columns          [{key, label, render?(row)}]
 *   formFields       [{key, label, type: 'text'|'number'|'date'|'select'|'textarea'|'checkbox', options?: [{value,label}], required?, default?, editOnly?}]
 *                    editOnly: shown only when changing an existing record
 *                    (for example Status on safety events), never on a new one.
 *   preparePatch     optional (patchBody, row) => patchBody; last say on the
 *                    change sent when saving an edit (for example adding the
 *                    closing date when the status moves to closed).
 *   buildPayload     optional (form, ctx) => payload — defaults to identity
 *   testidPrefix     for data-testid hooks
 *   refreshKey       changes → triggers reload
 *   help             short paragraph below the page header
 *   singular         optional singular name for "Add ...", "Edit ..." and
 *                    "Delete ...?" (default: worked out from the title, so
 *                    "Deliveries" gives "Delivery", not "Deliverie")
 *
 *   canEditRow       optional (row) => boolean; hides that row's Edit when false.
 *   canDeleteRow     optional (row) => boolean; hides that row's Delete when false.
 *
 *   editReasonConfig Bug #54 (2026-05-13) -- optional. When present AND
 *                    in edit mode AND the row's parent DR is locked,
 *                    render an edit_reason textarea + gate Save when
 *                    the patch is a field edit. Shape:
 *                      {
 *                        allowedFields: Set<string>  // status-only allowed
 *                        parentDrIdKey: string       // e.g. "daily_report_id"
 *                        minChars?: number           // default 10
 *                      }
 *                    Allowed=empty-set means "no status-only path" --
 *                    every edit requires a reason on a locked DR.
 */
const EDIT_REASON_MIN_DEFAULT = 10;

export default function CrudList({
  title, subtitle, listEndpoint, createEndpoint, patchEndpoint, deleteEndpoint,
  columns, formFields, buildPayload, testidPrefix = "crud", help, extraActions,
  emptyHint,
  singular,
  // Bucket D Fix G -- when set, the "+ Add" button is replaced with
  // this custom node (gallery pages route to today's DR instead of
  // opening an inline modal).
  customAddButton,
  // Bug #54 (2026-05-13) -- edit_reason capture for field edits.
  editReasonConfig = null,
  // 2026-11-30 -- optional (row) => boolean. When given, a row's Edit or
  // Delete button shows only when it returns true (role and ownership
  // rules, lib/rolePermissions). Not given = shown, as before.
  canEditRow = null,
  canDeleteRow = null,
  preparePatch = null,
}) {
  // "Deliveries" -> "Delivery" (cutting the last "s" gave "Deliverie").
  const singularName = singular || singularTitle(title);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({});

  const refresh = async () => {
    if (!listEndpoint) return;
    setLoading(true);
    try {
      const { data } = await api.get(listEndpoint);
      setRows(Array.isArray(data) ? data : (data?.results || []));
    } catch (e) {
      toast.error("Load failed");
    } finally { setLoading(false); }
  };

  useEffect(() => { refresh(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [listEndpoint]);

  // Bug #54 (2026-05-13) -- per-row edit_reason capture state. Reset
  // on every startCreate/startEdit; lazy-fetch the parent DR's status
  // on startEdit so the textarea + gate render conditionally.
  const [editReason, setEditReason] = useState("");
  const [editLockedDr, setEditLockedDr] = useState(false);
  // 12/08/2026: someone else's submitted / approved report -- only a
  // close-out (status-only change) may be saved; anything else is shown as
  // read-only with a plain note instead of failing on save.
  const [editLockedRefused, setEditLockedRefused] = useState(false);
  const reasonMin = (editReasonConfig && editReasonConfig.minChars) || EDIT_REASON_MIN_DEFAULT;

  const startCreate = () => {
    const def = {};
    visibleFormFields(formFields, null).forEach((f) => { def[f.key] = f.default ?? (f.type === "checkbox" ? false : ""); });
    setForm(def); setEditing(null); setOpen(true);
    setEditReason(""); setEditLockedDr(false); setEditLockedRefused(false);
  };
  const startEdit = (row) => {
    const def = {};
    formFields.forEach((f) => { def[f.key] = storedFormValue(row, f) ?? (f.type === "checkbox" ? false : ""); });
    setForm(def); setEditing(row); setOpen(true);
    setEditReason(""); setEditLockedDr(false); setEditLockedRefused(false);
    // Lazy-fetch parent DR lock state if configured.
    if (editReasonConfig && editReasonConfig.parentDrIdKey) {
      const drId = row[editReasonConfig.parentDrIdKey];
      if (drId) {
        api.get(`/daily-reports/${drId}`)
          .then(({ data }) => {
            const st = data?.status;
            if (st === "submitted" || st === "approved") {
              setEditLockedDr(true);
              setEditLockedRefused(!canChangeLockedReport(data));
            }
          })
          .catch(() => {});  // defensive: treat as unlocked on fetch failure
      }
    }
  };
  // Bug #54 + Bug #56 (2026-05-14) -- compute the set of fields the
  // user actually changed (form vs editing). Single source of truth
  // for BOTH:
  //   - the Bug #54 isFieldEditCrud gate (do any changed fields fall
  //     outside the status-only allowed set?)
  //   - the Bug #56 PATCH body builder (send ONLY changed fields,
  //     not the full row; the legacy /crud endpoint accepted extras
  //     but the Bug #55 dedicated routers have Pydantic extras=forbid
  //     and 422 on project_id, tenant_id, created_at, etc. that the
  //     buildPayload helper used to inject for CREATE)
  //
  // Normalization rules:
  //   - null and "" are equal (Mongo-stored nulls vs form-state empty
  //     strings shouldn't count as changes)
  //   - numbers compared as Number(x) so "5" vs 5 vs 5.0 are equal
  //   - everything else compared via String()
  const changedFieldEntries = (() => {
    if (!editing) return [];
    const out = [];
    for (const f of formFields) {
      const fv = form[f.key];
      const ev = storedFormValue(editing, f);
      const same = (
        (fv == null && (ev == null || ev === ""))
        || (ev == null && (fv == null || fv === ""))
        || (f.type === "number" ? Number(fv ?? 0) === Number(ev ?? 0) : String(fv ?? "") === String(ev ?? ""))
      );
      if (!same) out.push([f.key, fv]);
    }
    return out;
  })();
  // Bug #54 gate: a "field edit" means at least one changed field is
  // OUTSIDE the status-only allowed set. Status-only patches (e.g.
  // RFI close with status + answer + date_responded) skip the gate
  // and ride Bug #49's backend exemption.
  const isFieldEditCrud = (() => {
    if (!editReasonConfig || !editing) return false;
    const allowed = editReasonConfig.allowedFields || new Set();
    for (const [k] of changedFieldEntries) {
      if (!allowed.has(k)) return true;
    }
    return false;
  })();
  const needsEditReasonCrud = !!editing && editLockedDr && isFieldEditCrud;
  // Someone else's locked report: a field change can never be saved.
  const refusedFieldEdit = !!editing && editLockedRefused && isFieldEditCrud;
  const editReasonValidCrud = (editReason || "").trim().length >= reasonMin;
  // Bucket D Fix E -- double-click guards: one for save, one for
  // per-row delete (Set tracks in-flight delete row ids).
  const [saving, setSaving] = useState(false);
  const [deletingIds, setDeletingIds] = useState(new Set());
  const submit = async () => {
    if (saving) return;
    // 2026-11-30: on a new record, name the empty required box in plain
    // words instead of letting the server answer "String should have at
    // least 1 character" (for example a change order with no description).
    if (!editing) {
      const missing = firstMissingRequired(formFields, form);
      if (missing) {
        toast.error(`Please fill in ${missing.label}.`);
        return;
      }
    }
    // Bug #54 -- client-side gate before payload assembly. Backend
    // would 422 anyway but the textarea + counter give clearer UX.
    if (refusedFieldEdit) {
      toast.error(LOCKED_CHANGE_REFUSED_TEXT);
      return;
    }
    if (needsEditReasonCrud && !editReasonValidCrud) {
      toast.error(
        `Give a reason (at least ${reasonMin} characters): this report was already submitted.`,
      );
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        // Bug #56 (2026-05-14) -- PATCH body is the field-level DIFF
        // (form vs editing), NOT the full row spread through
        // buildPayload. buildPayload was designed for CREATE where
        // project_id is mandatory; on PATCH the dedicated Bug #55
        // routers' Update models have Pydantic extras=forbid and
        // reject project_id / tenant_id / created_at as "Extra inputs
        // are not permitted". Sending only the diff:
        //   - avoids the 422 on all entities routed through dedicated
        //     routers (rfis, qc-issues, safety-events)
        //   - keeps payloads minimal for legacy /crud entities too
        //     (no behavior regression since /crud accepted extras)
        //   - matches the backend's "patch what changed" semantics
        const patchBody = {};
        for (const [k, v] of changedFieldEntries) {
          patchBody[k] = v;
        }
        // Same empty-string -> null + number coercion normalization
        // as the pre-Bug #56 full-payload path, but applied ONLY to
        // fields actually in the diff (don't reintroduce unchanged
        // fields via the formFields.forEach loop).
        formFields.forEach((f) => {
          if (!(f.key in patchBody)) return;
          if (!f.required && patchBody[f.key] === "") patchBody[f.key] = null;
          if (f.type === "number" && patchBody[f.key] !== null
              && patchBody[f.key] !== undefined && patchBody[f.key] !== "") {
            patchBody[f.key] = Number(patchBody[f.key]);
          }
        });
        // Bug #54 -- attach edit_reason on PATCH when supplied. Empty
        // is omitted (backend doesn't need it on draft DRs or on
        // status-only patches via Bug #49 exemption).
        const finalBody = preparePatch ? preparePatch(patchBody, editing) : patchBody;
        if (editReason && editReason.trim()) {
          finalBody.edit_reason = editReason.trim();
        }
        await api.patch(patchEndpoint(editing), finalBody);
        toast.success("Saved");
      } else {
        // CREATE -- full payload via buildPayload (which injects
        // project_id and any other create-time scaffolding).
        const payload = buildPayload ? buildPayload(form, editing) : { ...form };
        formFields.forEach((f) => {
          if (!f.required && payload[f.key] === "") payload[f.key] = null;
          if (f.type === "number" && payload[f.key] !== null
              && payload[f.key] !== undefined && payload[f.key] !== "") {
            payload[f.key] = Number(payload[f.key]);
          }
        });
        await api.post(createEndpoint, payload);
        toast.success("Created");
      }
      setOpen(false);
      refresh();
    } catch (e) {
      toast.error(e.response?.data?.detail?.[0]?.msg || e.response?.data?.detail || "Save failed");
    } finally { setSaving(false); }
  };
  const remove = async (row) => {
    if (deletingIds.has(row.id)) return;
    // pt.37: themed modal (was window.confirm). CrudList backs many
    // resource pages (crews, equipment, rfis, deliveries, work-items,
    // change-orders, etc.) — each gets the generic "Delete X?" wording
    // driven by the page title prop.
    const one = inSentence(singularName);
    const shown = valueAsText(row.name || row.description || row.label);
    const opts = {
      title: `Delete ${one}?`,
      message: shown ? `"${shown.slice(0, 200)}" will be removed.` : undefined,
      confirmText: `Delete ${one}`,
    };
    // A record filed on a daily report: on a submitted or approved report
    // the reason is asked for here (lib/lockedRecordDelete, 12/08/2026).
    let cfg = {};
    if (recordReportId(row)) {
      cfg = await confirmRecordDelete(row, opts);
      if (!cfg) return;
    } else {
      const ok = await confirmAction({ ...opts, icon: "trash" });
      if (!ok) return;
    }
    setDeletingIds((prev) => new Set(prev).add(row.id));
    try {
      await api.delete(deleteEndpoint(row), cfg);
      toast.success("Deleted");
      refresh();
    } catch (e) {
      toast.error(e.response?.data?.detail || "Delete failed");
    } finally {
      setDeletingIds((prev) => { const n = new Set(prev); n.delete(row.id); return n; });
    }
  };

  // Compact-mobile-card headline (2026-07-01): on phones each row is a compact
  // card (see .crud-list-table-wrap in index.css). One column becomes the bold
  // headline: an explicit `primary: true` column, else the first column (which
  // across every CrudList config is the natural identifier — Name/First/etc.).
  // Columns marked `hideMobile: true` drop off the phone card (still on desktop).
  const mobilePrimaryKey = (columns.find((c) => c.primary) || columns[0] || {}).key;

  return (
    <div data-testid={`${testidPrefix}-page`} className="space-y-4">
      {/* max-md:flex-wrap -- shared by every CRUD page (Resources, etc.). On a
          320px phone the title + action group (extraActions + "Add ...") can
          overflow one row; wrapping drops the actions below the title instead
          of clipping the Add button. Desktop stays a single justified row. */}
      <div className="flex items-center justify-between max-md:flex-wrap max-md:gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          {subtitle && <p className="text-sm text-slate-500 page-desc">{subtitle}</p>}
        </div>
        <div className="flex items-center gap-2">
          {extraActions}
          {customAddButton ? customAddButton : createEndpoint && (
            <Button data-testid={`${testidPrefix}-add`} onClick={startCreate} className="bg-blue-600 hover:bg-blue-700 gap-1 max-md:min-h-[44px]">
              Add {inSentence(singularName)}
            </Button>
          )}
        </div>
      </div>

      {help && <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded p-2 page-desc">{help}</div>}

      <div className="surface overflow-hidden crud-list-table-wrap">
        {/* pt.37: dense-table-bordered → header-only vertical
            dividers (Option C). CrudList backs RFIs, Deliveries,
            Crews, Equipment, People, Certifications, Availability,
            Specs etc. — all 4-7 column tables, the right tier for
            this treatment. The 10+ col workhorse tables (Tasks,
            Lookahead, Submittals, DR Activity Log, Resource
            Leveling) don't use CrudList. */}
        <table className="dense-table dense-table-bordered">
          <thead>
            <tr>
              {columns.map((c) => <th key={c.key}>{c.label}</th>)}
              {(patchEndpoint || deleteEndpoint) && <th className="w-20 text-right">Actions</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((raw, i) => { const r = safeRow(raw); return (
              <tr key={r.id || i} data-testid={`${testidPrefix}-row-${r.id || i}`}>
                {columns.map((c) => {
                  const cls = [
                    c.key === mobilePrimaryKey ? "col-primary" : ((c.fullWidth || c._isChips) ? "col-fullwidth" : ""),
                    c.hideMobile ? "col-hide-m" : "",
                  ].filter(Boolean).join(" ") || undefined;
                  return (
                    <td key={c.key} data-label={c.label} className={cls}>{safeCell(c.render ? c.render(r) : (r[c.key] ?? "—"))}</td>
                  );
                })}
                {(patchEndpoint || deleteEndpoint) && (
                  <td className="text-right" data-label="">
                    {patchEndpoint && (!canEditRow || canEditRow(r)) && (
                      <button data-testid={`${testidPrefix}-edit-${r.id}`} onClick={() => startEdit(raw)} className="h-7 w-7 grid place-items-center rounded hover:bg-slate-100 text-slate-500 max-md:min-h-[44px] max-md:min-w-[44px]"><Pencil className="h-3.5 w-3.5" /></button>
                    )}
                    {deleteEndpoint && (!canDeleteRow || canDeleteRow(r)) && (
                      <button data-testid={`${testidPrefix}-delete-${r.id}`} onClick={() => remove(raw)}
                        disabled={deletingIds.has(r.id)}
                        className="h-7 w-7 grid place-items-center rounded hover:bg-red-50 text-red-500 disabled:opacity-50 max-md:min-h-[44px] max-md:min-w-[44px]"><Trash2 className="h-3.5 w-3.5" /></button>
                    )}
                  </td>
                )}
              </tr>
            ); })}
            {!rows.length && !loading && (
              <tr><td colSpan={columns.length + 1} className="text-center py-8 text-sm text-slate-500">{emptyHint || "No records yet."}</td></tr>
            )}
            {loading && rows.length === 0 && (
              <tr><td colSpan={columns.length + 1} className="text-center py-8 text-sm text-slate-400">Loading…</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle>{editing ? `Edit ${inSentence(singularName)}` : `New ${inSentence(singularName)}`}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            {visibleFormFields(formFields, editing).map((f) => (
              <FormField key={f.key} f={f} value={form[f.key]} onChange={(v) => setForm({ ...form, [f.key]: v })} testidPrefix={testidPrefix} />
            ))}
            {/* Bug #54 (2026-05-13) -- edit_reason textarea for field
                edits on locked-DR rows. Renders only in edit mode +
                locked parent DR. The empty-allowed-set case (safety
                events have no status-only path) shows the textarea on
                ANY edit; for others the label hints when it's optional
                (status-only) vs required (field edit). */}
            {editing && editLockedRefused && (
              <div data-testid={`${testidPrefix}-locked-refused`}
                className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                {LOCKED_CHANGE_REFUSED_TEXT} You can still close it out (change only its status).
              </div>
            )}
            {editing && editLockedDr && !editLockedRefused && editReasonConfig && (
              <div className="pt-2 border-t border-slate-100">
                <label className="field-label" htmlFor={`${testidPrefix}-edit-reason`}>
                  Reason for the change{isFieldEditCrud ? " *" : " (not needed when you only close it out)"}
                </label>
                <textarea
                  id={`${testidPrefix}-edit-reason`}
                  data-testid={`${testidPrefix}-edit-reason`}
                  rows={2}
                  maxLength={500}
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                  placeholder={`Why is this changing after the report was submitted? (at least ${reasonMin} characters)`}
                  className="mt-1 w-full p-2 rounded border border-slate-200 text-sm" />
                <div className="text-xs text-slate-500 text-right">
                  {(editReason || "").trim().length} / {reasonMin} characters at least
                  {isFieldEditCrud ? " — needed for this change" : ""}
                </div>
              </div>
            )}
            <Button data-testid={`${testidPrefix}-save`} onClick={submit}
              disabled={saving || refusedFieldEdit || (needsEditReasonCrud && !editReasonValidCrud)}
              title={needsEditReasonCrud && !editReasonValidCrud
                ? `Give a reason (at least ${reasonMin} characters): this report was already submitted.`
                : undefined}
              className="bg-blue-600 hover:bg-blue-700 w-full disabled:opacity-50 max-md:min-h-[44px]">{saving ? "Saving…" : (editing ? "Save changes" : "Create")}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

