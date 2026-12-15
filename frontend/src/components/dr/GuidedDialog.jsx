// Guided prompt dialog — React port of the approved desktop mockup
// (ICE-DR-guided.html). One reusable dialog that fills every form one
// question at a time: big question, one input group per screen,
// Back · progress dots · Next/Save, optional steps with Skip, conditional
// steps via `when(answers)`, and a "Does this look right?" summary with
// Edit links. Closing mid-flow shows an in-page confirm strip — never a
// native popup.
//
// Session shapes (parent owns the state):
//   {kind:'chooser', title, sub, types:[[label, gloss, key]], onPick(key)}
//   {kind:'flow', flow, fromChooser?:fn}   — Back on step 0 returns to chooser
//   {kind:'custom', title, sub, body, foot} — e.g. the Review & submit screen
//
// Flow schema (identical to the mockup):
//   {title, sub, save, saving?, steps:[{q, gloss?, optional?, when?(a),
//     fields:[{k,label,t,opts?,req?,ph?,def?,min?,max?,int?,stp?,mini?,tasks?,
//              check?(value) -> error text | null, fmt?(value) -> summary text,
//              onChange?(value) -> called as the value is typed}]}],
//     onSave(answers) -> may return a Promise}
// A stepper field only accepts a number (a comma works as the decimal
// point), at least `min`, at most `max`, and a whole number when `int`.
// "crewsize" is the crew workers/hours input (components/dr/CrewSizeInput).
// "names" is one name box per worker; the worker count comes from
// `count?(answers)` or the answer named by `countKey`. "textpick" is free
// text with a list to pick from (`opts` may be a function of the answers).
// `fill?(value, answers)` may fill other answers when a field changes.
import { Fragment, isValidElement, useEffect, useMemo, useRef, useState } from "react";
import WorkerNamesInput, { cleanNames, missingNames } from "./WorkerNamesInput";
import CrewSizeInput from "./CrewSizeInput";
import { formatDateDisplay, formatDateTimeDisplay } from "../../lib/dateUtil";
import { parseDecimal } from "../../lib/crewHours";

function hasVal(v) {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return true; // File / {task,days} objects
  return String(v).trim() !== "";
}
function dispVal(v) {
  // Several picked photos (12/11/2026): "3 photos: a.jpg, b.png, c.jpg".
  if (Array.isArray(v) && v.length && typeof File !== "undefined" && v.every((x) => x instanceof File)) {
    const names = v.slice(0, 5).map((f) => f.name).join(", ");
    return v.length === 1 ? v[0].name
      : `${v.length} photos: ${names}${v.length > 5 ? ` and ${v.length - 5} more` : ""}`;
  }
  if (Array.isArray(v))
    return v
      .map((x) =>
        x && typeof x === "object"
          ? x.task + (hasVal(x.days) ? ` — ${x.days} day${String(x.days) === "1" ? "" : "s"}` : "")
          : x
      )
      .join(", ");
  if (v && typeof v === "object" && v.name) return v.name;
  return String(v);
}

// Plain error text for a field's current value, or null when it is fine.
export function fieldError(fd, value) {
  if (typeof fd.check === "function") {
    const err = fd.check(value);
    if (err) return err;
  }
  if (fd.t === "stepper" && hasVal(value)) {
    const n = parseDecimal(value);
    if (!Number.isFinite(n)) return `${fd.label} must be a number.`;
    if (fd.int && !Number.isInteger(n)) return `${fd.label} must be a whole number.`;
    if (fd.min !== undefined && n < fd.min) return `${fd.label} must be at least ${fd.min}.`;
    if (fd.max !== undefined && n > fd.max) return `${fd.label} can't be more than ${fd.max}.`;
  }
  return null;
}

// How many name boxes a "names" field shows: fd.count(answers) when given
// (e.g. the total workers of a crew with different hours), else the answer
// named by fd.countKey.
export function namesCount(fd, answers) {
  const a = answers || {};
  return typeof fd.count === "function" ? fd.count(a) : a[fd.countKey];
}

function FieldInput({ fd, value, showDone, onSet, onToggleDone, solo, answers }) {
  const [filter, setFilter] = useState("");
  switch (fd.t) {
    // One name box per worker; the count comes from another answer
    // (fd.countKey), e.g. the "Workers" stepper on the crew flow.
    case "names":
      return (
        <WorkerNamesInput count={namesCount(fd, answers)} value={value}
          onChange={(v) => onSet(fd.k, v)} inputClassName="gi" testid={`gf-${fd.k}`} />
      );
    // Free text with a list to pick from (e.g. the project's subcontractors).
    // Typing filters the list; any typed value is still accepted.
    case "textpick": {
      const opts = (typeof fd.opts === "function" ? fd.opts(answers || {}) : fd.opts) || [];
      // Filter by what's typed (also after a pick, so the chips don't jump).
      const q = String(value || "").trim().toLowerCase();
      const shown = (q ? opts.filter((o) => String(o.label || o).toLowerCase().includes(q)) : opts).slice(0, 40);
      return (
        <div>
          <input className="gi" value={value || ""} placeholder={fd.ph || ""}
            onChange={(e) => onSet(fd.k, e.target.value)} data-testid={`gf-${fd.k}`} />
          {shown.length > 0 && (
            <div className="chipgrid" style={{ marginTop: 10 }} data-testid={`gf-${fd.k}-list`}>
              {shown.map((o) => {
                const label = o.label || o;
                return (
                  <button type="button" key={label} className={`gchip${String(value || "").trim().toLowerCase() === label.toLowerCase() ? " sel" : ""}`}
                    onClick={() => onSet(fd.k, label)}>{label}</button>
                );
              })}
            </div>
          )}
          {fd.emptyHint && opts.length === 0 && <div className="hint">{fd.emptyHint}</div>}
        </div>
      );
    }
    case "text":
      return (
        <input className="gi" value={value || ""} placeholder={fd.ph || ""}
          onChange={(e) => onSet(fd.k, e.target.value)} data-testid={`gf-${fd.k}`} />
      );
    case "textarea":
      return (
        <textarea className="gi ta" value={value || ""} placeholder={fd.ph || ""}
          onChange={(e) => onSet(fd.k, e.target.value)} data-testid={`gf-${fd.k}`} />
      );
    case "number":
      return (
        <input className="gi num" type="number" step={fd.stp || undefined} value={value ?? ""}
          placeholder={fd.ph || ""} onChange={(e) => onSet(fd.k, e.target.value)} data-testid={`gf-${fd.k}`} />
      );
    case "datetime":
      return (
        <input className="gi" type="datetime-local" value={value || ""}
          onChange={(e) => onSet(fd.k, e.target.value)} data-testid={`gf-${fd.k}`} />
      );
    case "date":
      return (
        <input className="gi" type="date" style={{ maxWidth: 220 }} value={value || ""}
          onChange={(e) => onSet(fd.k, e.target.value)} data-testid={`gf-${fd.k}`} />
      );
    case "stepper": {
      const step = (d) => {
        let cur = parseFloat(value);
        if (isNaN(cur)) cur = fd.def !== undefined ? fd.def : 0;
        let nv = cur + d * (fd.stp || 1);
        if (fd.min !== undefined && nv < fd.min) nv = fd.min;
        if (fd.max !== undefined && nv > fd.max) nv = fd.max;
        onSet(fd.k, Math.round(nv * 10) / 10);
      };
      return (
        <div className="stq">
          <button type="button" onClick={() => step(-1)}>&minus;</button>
          <input value={value ?? ""} onChange={(e) => onSet(fd.k, e.target.value)} data-testid={`gf-${fd.k}`} />
          <button type="button" onClick={() => step(1)}>+</button>
        </div>
      );
    }
    case "crewsize":
      return <CrewSizeInput value={value} onChange={(v) => onSet(fd.k, v)} testidPrefix={`gf-${fd.k}`} />;
    case "choice": {
      const short = fd.opts.every((o) => (o.label || o).length <= 22);
      const wrapCls = solo ? "opts" + (fd.opts.length >= 4 && short ? " two" : "") : "pillrow";
      const bcls = solo ? "opt" : "pl";
      return (
        <div className={wrapCls}>
          {fd.opts.map((o) => {
            const label = o.label || o;
            const val = o.value !== undefined ? o.value : o;
            return (
              <button type="button" key={`${label}::${String(val)}`} className={`${bcls}${value === val ? " sel" : ""}`}
                onClick={() => onSet(fd.k, val)}>{label}</button>
            );
          })}
        </div>
      );
    }
    case "chips":
    case "multichips": {
      const multi = fd.t === "multichips";
      // Options may depend on other answers (e.g. a filled-in trade that
      // isn't in the usual list is shown as an extra chip).
      fd = { ...fd, opts: (typeof fd.opts === "function" ? fd.opts(answers || {}) : fd.opts) || [] };
      const q = filter.toLowerCase();
      return (
        <div>
          {fd.opts.length > 8 && (
            <input className="gi gsearch" placeholder="Type to filter…" value={filter}
              onChange={(e) => setFilter(e.target.value)} />
          )}
          <div className="chipgrid">
            {fd.opts.map((o) => {
              const label = o.label || o;
              const val = o.value !== undefined ? o.value : o;
              if (q && !label.toLowerCase().includes(q)) return null;
              const sel = multi ? Array.isArray(value) && value.includes(val) : value === val;
              return (
                <button type="button" key={`${label}::${String(val)}`} className={`gchip${sel ? " sel" : ""}`}
                  onClick={() => {
                    if (!multi) return onSet(fd.k, val);
                    let arr = Array.isArray(value) ? value.slice() : [];
                    arr = arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val];
                    onSet(fd.k, arr);
                  }}>{label}</button>
              );
            })}
          </div>
        </div>
      );
    }
    case "file":
      return (
        <div className="fdrop">
          <div style={{ fontWeight: 700, marginBottom: 4 }}>
            {fd.multiple ? "Pick photos from this computer" : "Pick a photo from this computer"}
          </div>
          <div className="hint" style={{ margin: "0 0 10px" }}>
            {fd.multiple
              ? "Hold Ctrl (or Shift) to pick several photos at once."
              : "Photos are usually added from your phone. You can also pick a file from this computer."}
          </div>
          <input type="file" accept="image/*" className="gi" style={{ padding: 10 }} multiple={!!fd.multiple}
            onChange={(e) => {
              const files = Array.from(e.target.files || []);
              onSet(fd.k, files.length ? (fd.multiple ? files : files[0]) : undefined);
            }} data-testid={`gf-${fd.k}`} />
          <div className="hint" data-testid={`gf-${fd.k}-picked`}>
            {Array.isArray(value) && value.length > 1
              ? `${value.length} photos picked: ${value.slice(0, 5).map((f) => f.name).join(", ")}${value.length > 5 ? ` and ${value.length - 5} more` : ""}`
              : (hasVal(value) ? dispVal(Array.isArray(value) ? value.map((f) => f.name) : value) : "")}
          </div>
        </div>
      );
    case "taskimpact": {
      const arr = Array.isArray(value) ? value : [];
      const tasks = (fd.tasks || []).filter((t) => showDone || !t.done || arr.some((x) => x.task === t.name));
      return (
        <div>
          <div className="chipgrid">
            {tasks.map((t) => {
              const sel = arr.some((x) => x.task === t.name);
              return (
                <button type="button" key={t.name} className={`gchip${sel ? " sel" : ""}`}
                  onClick={() => {
                    const next = arr.slice();
                    const i = next.findIndex((x) => x.task === t.name);
                    if (i >= 0) next.splice(i, 1);
                    else next.push({ task: t.name, id: t.id, days: "" });
                    onSet(fd.k, next);
                  }}>{t.name}</button>
              );
            })}
          </div>
          <div style={{ marginTop: 8 }}>
            <button type="button" className="btn link" onClick={onToggleDone}>
              {showDone ? "Hide completed tasks" : "Show completed tasks"}
            </button>
          </div>
          {arr.length > 0 && (
            <div style={{ marginTop: 6 }}>
              {arr.map((x, i) => (
                <div key={x.task} style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 10, flexWrap: "wrap" }}>
                  <span style={{ flex: 1, minWidth: 180, fontWeight: 600 }}>{x.task}</span>
                  <label style={{ color: "var(--muted)", fontSize: 14, fontWeight: 600 }}>Days it loses</label>
                  <input className="gi num" type="number" step="0.5" style={{ maxWidth: 110 }} value={x.days}
                    placeholder="e.g. 1"
                    onChange={(e) => {
                      const next = arr.slice();
                      next[i] = { ...next[i], days: e.target.value };
                      onSet(fd.k, next);
                    }} />
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }
    default:
      return null;
  }
}

function FlowRunner({ flow, fromChooser, onClose, closeReq }) {
  const [answers, setAnswers] = useState(() => {
    const a = {};
    flow.steps.forEach((s) => s.fields.forEach((fd) => { if (fd.def !== undefined) a[fd.k] = fd.def; }));
    return a;
  });
  const [i, setI] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // guards Enter double-save (state is stale in the keydown closure)
  const dirtyRef = useRef(false);
  const bodyRef = useRef(null);
  // If this runner unmounts while onSave is in flight (user closed it, or a
  // new dialog replaced it), the late resolution must NOT call onClose —
  // that would close whatever dialog the user has open NOW.
  // Set true in the effect BODY (not just init) — StrictMode's simulated
  // unmount runs the cleanup once on mount, and the ref must recover.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const vs = useMemo(() => flow.steps.filter((s) => !s.when || s.when(answers)), [flow, answers]);
  const idx = Math.min(i, vs.length);
  const onSum = idx >= vs.length;
  const s = onSum ? null : vs[idx];
  const total = vs.length + 1;

  // A field may also check its value (fd.check returns a plain message,
  // e.g. "Enter at least 1 worker"); the message shows under the field and
  // Next stays off until it is fixed. A required "names" field needs every
  // worker's name.
  const filledOk = (fd) => (fd.t === "names"
    ? (!fd.req || missingNames(answers[fd.k], namesCount(fd, answers)) === 0)
    : (!fd.req || hasVal(answers[fd.k])));
  const stepValid = (st) => !st || st.fields.every((fd) => filledOk(fd)
    && !fieldError(fd, answers[fd.k]));
  const canNext = onSum || stepValid(s);
  // Why Next is off when names are still blank: with a long list the blank
  // box can be far off screen, so the count shows next to the button.
  const blankNames = s ? s.fields.reduce((t, fd) => t + (fd.t === "names" && fd.req
    ? missingNames(answers[fd.k], namesCount(fd, answers)) : 0), 0) : 0;

  // A field may fill other answers when it changes (fd.fill), e.g. picking a
  // company fills in that company's last crew names.
  const set = (k, v) => {
    dirtyRef.current = true;
    const fd = flow.steps.flatMap((st) => st.fields).find((f) => f.k === k);
    setAnswers((p) => {
      const extra = fd && fd.fill ? (fd.fill(v, p) || {}) : {};
      return { ...p, [k]: v, ...extra };
    });
    // A field may mirror its value outside the dialog as it is typed (the
    // reason box on a submitted report keeps the page's reason in step).
    if (fd && typeof fd.onChange === "function") { try { fd.onChange(v); } catch { /* ignore */ } }
  };

  const next = async () => {
    if (busy || busyRef.current) return;
    if (onSum) {
      // A required step may have slid into view (or emptied) since the
      // user last passed it — never save past an invalid visible step.
      const firstInvalid = vs.findIndex((st) => !stepValid(st));
      if (firstInvalid >= 0) { setI(firstInvalid); return; }
      busyRef.current = true;
      setBusy(true);
      try {
        // Submit only the answers belonging to VISIBLE steps — a value
        // entered on a step whose when() later turned false must not leak.
        const visKeys = new Set(vs.flatMap((st) => st.fields.map((fd) => fd.k)));
        const cleaned = Object.fromEntries(Object.entries(answers).filter(([k]) => visKeys.has(k)));
        await flow.onSave(cleaned);
        if (aliveRef.current) onClose();
      } catch (e) {
        if (aliveRef.current) {
          busyRef.current = false; setBusy(false);
          setConfirm((c) => (c === "busy" ? false : c));
        }
      }
      return;
    }
    if (!stepValid(s)) return;
    setI(idx + 1);
  };
  const back = () => {
    if (idx === 0) { if (fromChooser) fromChooser(); return; }
    setI(idx - 1);
  };
  const skip = () => {
    setAnswers((p) => {
      const n = { ...p };
      s.fields.forEach((fd) => { delete n[fd.k]; });
      return n;
    });
    dirtyRef.current = true;
    setI(idx + 1);
  };
  const requestClose = () => {
    // While a save is running (for example a batch of photos uploading),
    // say so instead of "your answers will be lost": the save carries on
    // after the dialog closes (12/11/2026, QA c2).
    if (busyRef.current) {
      if (!confirm) setConfirm("busy");
      return;
    }
    if (dirtyRef.current) {
      // First request shows the confirm strip; further backdrop clicks /
      // Escapes while it's showing do nothing — only the strip's explicit
      // "Close" button discards (a double-click must not nuke answers).
      if (!confirm) setConfirm(true);
      return;
    }
    onClose();
  };

  // Backdrop clicks (mockup parity): a clean flow closes, a dirty flow
  // shows the in-page confirm strip. The overlay bumps closeReq; a ref of
  // the last-seen value keeps a stale count from closing a NEW flow that
  // mounts while closeReq > 0.
  const seenCloseReq = useRef(closeReq);
  useEffect(() => {
    if (closeReq !== seenCloseReq.current) {
      seenCloseReq.current = closeReq;
      requestClose();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeReq]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    if (!confirm && !onSum && bodyRef.current) {
      const fi = bodyRef.current.querySelector("input.gi:not([type=file]),textarea.gi");
      if (fi) fi.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idx, confirm]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); requestClose(); return; }
      if (e.key === "Enter" && !confirm) {
        const t = e.target;
        // Let focused controls act natively: buttons activate, the file
        // picker opens, the chip filter keeps typing focus. Text inputs
        // keep Enter-advances (the intended fast path).
        if (t && (t.tagName === "TEXTAREA" || t.tagName === "BUTTON"
          || (t.tagName === "INPUT" && t.type === "file") || t.closest(".gsearch"))) return;
        if (canNext && !busyRef.current) { e.preventDefault(); next(); }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canNext, confirm, onSum, idx, answers, busy]);

  const summaryRows = () => {
    const rows = [];
    vs.forEach((st, si) => {
      const filled = st.fields.filter((fd) => hasVal(answers[fd.k]));
      if (!filled.length) {
        rows.push(
          <div className="sumrow" key={`s${si}`}>
            <span className="sl">{st.optional ? st.q : st.fields[0].label}</span>
            <span className="sv"><span className="none">{st.optional ? "Skipped" : "—"}</span></span>
            <button className="sedit" disabled={busy} onClick={() => { setI(si); setConfirm(false); }}>Edit</button>
          </div>
        );
      } else {
        filled.forEach((fd) => {
          let v = answers[fd.k];
          if (fd.t === "names") v = cleanNames(v, namesCount(fd, answers)).filter(Boolean);
          // Dates read MM/DD/YYYY in the summary (2026-11-30).
          if (fd.t === "date") v = formatDateDisplay(v);
          if (fd.t === "datetime") v = formatDateTimeDisplay(v);
          // Options may depend on the answers (a function).
          const opts = (typeof fd.opts === "function" ? fd.opts(answers) : fd.opts) || [];
          if (typeof fd.fmt === "function") v = fd.fmt(v);
          else if (opts.length && typeof opts[0] === "object") {
            const toLabel = (val) => { const o = opts.find((x) => x.value === val); return o ? o.label : val; };
            v = Array.isArray(v) ? v.map(toLabel) : toLabel(v);
          }
          // A flow may format a value as its own small layout (the photo
          // dialog's done / failed list after a partial save).
          const node = isValidElement(v) ? v : null;
          rows.push(
            <div className="sumrow" key={`s${si}-${fd.k}`}>
              <span className="sl">{fd.label}</span>
              <span className="sv">{node || dispVal(v)}</span>
              <button className="sedit" disabled={busy} onClick={() => { setI(si); setConfirm(false); }}>Edit</button>
            </div>
          );
        });
      }
    });
    return rows;
  };

  return (
    <div className="gdlg" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
      <div className="ghead">
        <div>
          <div className="gt">{flow.title}</div>
          <div className="gs">{flow.sub || ""}</div>
        </div>
        <button className="gx" onClick={requestClose} title="Close">&times;</button>
      </div>
      <div className="gbody" ref={bodyRef}>
        {confirm === "busy" && busy && (
          <div className="cstrip" data-testid="g-busy-close">
            <span>{flow.busyCloseText || "Still saving. Closing this won't stop it, but don't reload or leave the page until it's done."}</span>
            <span style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
              <button className="btn small" onClick={() => setConfirm(false)}>Keep waiting</button>
              <button className="btn small" onClick={onClose}>Close</button>
            </span>
          </div>
        )}
        {confirm && confirm !== "busy" && (
          <div className="cstrip">
            <span>Close without saving? Your answers here will be lost.</span>
            <span style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
              <button className="btn small" onClick={() => setConfirm(false)}>Keep going</button>
              <button className="btn small danger" onClick={onClose}>Close</button>
            </span>
          </div>
        )}
        {onSum ? (
          <>
            <div className="gq">Does this look right?</div>
            <div className="ggloss">Check the answers — tap Edit to change one.</div>
            <div className="sumwrap">{summaryRows()}</div>
          </>
        ) : (
          <>
            <div className="gq">
              {s.q}
              {s.fields.length === 1 && s.fields[0].req ? <> <span className="req">*</span></> : null}
            </div>
            {s.gloss && <div className="ggloss">{typeof s.gloss === "function" ? s.gloss(answers) : s.gloss}</div>}
            {s.fields.map((fd) => {
              const solo = s.fields.length === 1;
              // crewsize shows its own message under the total.
              const problem = fd.t === "crewsize" ? null : fieldError(fd, answers[fd.k]);
              const field = (
                <FieldInput key={fd.k} fd={fd} value={answers[fd.k]} solo={solo} answers={answers}
                  showDone={showDone} onSet={set} onToggleDone={() => setShowDone((v) => !v)} />
              );
              // Same element tree with or without the message, so the input
              // keeps focus while the message comes and goes.
              const input = (
                <Fragment key={fd.k}>
                  {field}
                  {problem && <div className="hint gerr" role="alert" data-testid={`gf-${fd.k}-error`}>{problem}</div>}
                </Fragment>
              );
              if (solo) return input;
              return (
                <div className="fg" key={fd.k}>
                  {fd.label !== s.q && (
                    <label className="fl">
                      {fd.label}
                      {fd.req ? <> <span className="req">*</span></> : null}
                      {fd.mini ? <span style={{ color: "var(--muted)", fontWeight: 500, fontSize: 14 }}> {fd.mini}</span> : null}
                    </label>
                  )}
                  {input}
                </div>
              );
            })}
          </>
        )}
      </div>
      <div className="gfoot">
        <button className="btn" disabled={busy || (idx === 0 && !fromChooser)} onClick={back}>Back</button>
        <div className="gprog">
          {idx + 1} of {total}
          <span className="dots">
            {Array.from({ length: total }, (_, n) => <i key={n} className={n <= idx ? "on" : ""} />)}
          </span>
        </div>
        {blankNames > 0 && (
          <span className="wn-warn" role="status" data-testid="g-names-blank">
            {blankNames} name{blankNames === 1 ? "" : "s"} still blank
          </span>
        )}
        {s && s.optional && <button className="btn" onClick={skip}>Skip</button>}
        <button className="btn green" disabled={!canNext || busy} onClick={next} data-testid="g-next">
          {onSum ? (busy ? (flow.saving || "Saving…") : flow.save) : "Next"}
        </button>
      </div>
    </div>
  );
}

export default function GuidedDialog({ session, onClose }) {
  const [closeReq, setCloseReq] = useState(0);
  useEffect(() => { setCloseReq(0); }, [session]);
  // Every new session gets a fresh remount key even if the caller forgot
  // flowKey — two same-titled flows must never share FlowRunner state.
  const autoKey = useMemo(() => `gd-${Math.random().toString(36).slice(2)}`,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session]);
  useEffect(() => {
    if (!session || session.kind === "flow") return undefined;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [session, onClose]);

  if (!session) return null;
  return (
    <div className="goverlay show" onClick={(e) => {
      if (e.target !== e.currentTarget) return;
      if (session.kind === "flow") setCloseReq((c) => c + 1);
      else onClose();
    }}>
      {session.kind === "flow" ? (
        <FlowRunner key={session.flowKey || autoKey} flow={session.flow}
          fromChooser={session.fromChooser} onClose={onClose} closeReq={closeReq} />
      ) : (
        <div className="gdlg" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
          <div className="ghead">
            <div>
              <div className="gt">{session.title}</div>
              <div className="gs">{session.sub || ""}</div>
            </div>
            <button className="gx" onClick={onClose} title="Close">&times;</button>
          </div>
          <div className="gbody">{session.body}</div>
          <div className="gfoot">{session.foot}</div>
        </div>
      )}
    </div>
  );
}
