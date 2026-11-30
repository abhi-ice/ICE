// One box in the generic list form (CrudList). Kept in its own file so it can
// be checked without loading the network layer.
//
// 2026-11-30: each box carries an id and its label points at it (htmlFor),
// so screen readers announce the label and tapping the label focuses the box.
import { formFieldId } from "../lib/recordCloseOut";

export default function FormField({ f, value, onChange, testidPrefix }) {
  const id = formFieldId(testidPrefix, f.key);
  if (f.type === "checkbox") {
    return (
      <label htmlFor={id} className="flex items-center gap-2 text-sm">
        <input id={id} data-testid={id} type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />
        {f.label}
      </label>
    );
  }
  if (f.type === "select") {
    return (
      <div>
        <label className="field-label" htmlFor={id}>{f.label}{f.required && " *"}</label>
        <select id={id} data-testid={id} value={value ?? ""} onChange={(e) => onChange(e.target.value)} className="w-full h-9 px-2 rounded border border-slate-200 text-sm max-md:min-h-[44px]">
          <option value="">Select…</option>
          {(f.options || []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </div>
    );
  }
  if (f.type === "textarea") {
    return (
      <div>
        <label className="field-label" htmlFor={id}>{f.label}{f.required && " *"}</label>
        <textarea id={id} data-testid={id} value={value ?? ""} onChange={(e) => onChange(e.target.value)} className="w-full p-2 rounded border border-slate-200 text-sm h-24" />
      </div>
    );
  }
  return (
    <div>
      <label className="field-label" htmlFor={id}>{f.label}{f.required && " *"}</label>
      <input id={id} data-testid={id} type={f.type || "text"} step={f.step} value={value ?? ""} onChange={(e) => onChange(e.target.value)} className="w-full h-9 px-3 rounded border border-slate-200 max-md:min-h-[44px]" />
    </div>
  );
}
