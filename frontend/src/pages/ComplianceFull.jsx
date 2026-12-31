// Compliance — NIST 800-171 control mapping + audit-log integrity verifier.
// Master prompt §28 (compliance) + §30 (audit chain).
import { useEffect, useState } from "react";
import { ShieldCheck, FileCheck, AlertTriangle, Check } from "lucide-react";
import api from "../lib/api";
import { Button } from "../components/ui/button";
import { auditErrorMessage, describeChainCheck } from "../lib/auditDisplay";

// Regression 12/31/2026: the control table showed bare family codes
// (AC, AU, ...). These are the NIST 800-171 family names; an unknown
// code still shows as stored.
export const NIST_FAMILY_NAMES = {
  AC: "Access control",
  AT: "Awareness and training",
  AU: "Audit and accountability",
  CM: "Configuration management",
  IA: "Identification and authentication",
  IR: "Incident response",
  MA: "Maintenance",
  MP: "Media protection",
  PS: "Personnel security",
  PE: "Physical protection",
  RA: "Risk assessment",
  CA: "Security assessment",
  SC: "System and communications protection",
  SI: "System and information integrity",
};
export function nistFamilyName(code) {
  const k = String(code || "").trim().toUpperCase();
  return NIST_FAMILY_NAMES[k] || String(code || "");
}

export default function Compliance() {
  const [nist, setNist] = useState(null);
  const [nistError, setNistError] = useState(null);
  const [chain, setChain] = useState(null);
  // 11/30/2026: a refused or failed check used to throw an uncaught error
  // and leave the card empty. The reason is now shown in plain words, and
  // the button stays off for someone the server will always refuse.
  const [chainError, setChainError] = useState(null);
  const [forbidden, setForbidden] = useState(false);
  const [verifying, setVerifying] = useState(false);

  useEffect(() => {
    api.get("/compliance/nist-800-171")
      .then(({ data }) => setNist(data))
      .catch((e) => setNistError(e?.response?.data?.detail && typeof e.response.data.detail === "string"
        ? e.response.data.detail : "Could not load the control list. Please try again."));
  }, []);

  const runVerify = async () => {
    setVerifying(true);
    try {
      const { data } = await api.get("/audit-log/verify-chain");
      setChain(data);
      setChainError(null);
    } catch (e) {
      setChain(null);
      setChainError(auditErrorMessage(e));
      setForbidden(e?.response?.status === 403);
    } finally { setVerifying(false); }
  };

  useEffect(() => { runVerify(); }, []);
  const summary = describeChainCheck(chain);
  const divergences = Array.isArray(chain?.divergences) ? chain.divergences : [];

  return (
    <div data-testid="compliance-page" className="space-y-4 max-w-6xl">
      <div className="flex items-center gap-2">
        <ShieldCheck className="h-5 w-5 text-emerald-600" />
        <h1 className="text-2xl font-semibold tracking-tight">Compliance</h1>
      </div>

      {/* Audit-chain integrity card */}
      <div data-testid="audit-chain" className="surface p-4">
        <div className="flex items-center justify-between mb-3">
          <div>
            <div className="flex items-center gap-2"><FileCheck className="h-4 w-4" /><b>Audit log integrity</b></div>
            <p className="text-xs text-slate-500">Each audit entry carries a fingerprint (a SHA-256 hash) of its own content and of the entry before it, so a changed or removed entry shows up here.</p>
          </div>
          <Button data-testid="audit-verify" onClick={runVerify} disabled={verifying || forbidden} className="bg-blue-600 hover:bg-blue-700">{verifying ? "Checking…" : "Check audit log"}</Button>
        </div>
        {chainError && (
          <div data-testid="audit-chain-error"
            className={`p-3 rounded border text-sm ${forbidden ? "bg-slate-50 border-slate-200 text-slate-700" : "bg-red-50 border-red-200 text-red-800"}`}>
            {chainError}
          </div>
        )}
        {chain && (
          <div className="grid grid-cols-3 gap-3">
            <Metric label="Entries checked" value={chain.rows_examined ?? 0} testid="audit-rows" />
            <Metric label="Problems found" value={divergences.length} bad={divergences.length > 0} testid="audit-divergences" />
            <Metric label="Status"
              value={summary?.tone === "broken" ? "FAILED" : summary?.tone === "notes" ? "OK, with notes" : summary?.tone === "empty" ? "No entries" : "OK"}
              good={summary?.tone === "ok"} bad={summary?.tone === "broken"} testid="audit-status" />
          </div>
        )}
        {summary && (
          <div data-testid="audit-chain-summary"
            className={`mt-3 rounded border p-3 text-xs ${summary.tone === "broken" ? "bg-red-50 border-red-200"
              : summary.tone === "notes" ? "bg-amber-50 border-amber-200" : "bg-slate-50 border-slate-200"}`}>
            {summary.tone === "broken" && <AlertTriangle className="inline h-3.5 w-3.5 text-red-600 mr-1" />}
            {summary.headline}
            {summary.tone === "broken" && " Investigate now: an entry may have been changed or removed."}
            {summary.notes.length > 0 && (
              <ul className="mt-1 list-disc pl-5 space-y-0.5">
                {summary.notes.map((n) => <li key={n}>{n}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>
      {nistError && (
        <div data-testid="nist-error" className="p-3 rounded border text-sm bg-red-50 border-red-200 text-red-800">{nistError}</div>
      )}

      {/* NIST 800-171 mapping */}
      <div className="surface overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
          <div>
            <b>NIST 800-171 control mapping</b>
            {nist && <span className="ml-3 text-xs text-slate-500">{nist.summary.implemented} of {nist.summary.total} controls implemented · {nist.summary.families.length} control families</span>}
          </div>
        </div>
        <table className="dense-table">
          <thead><tr><th>Control number</th><th>Family</th><th>Control</th><th>How it is met</th><th>Status</th></tr></thead>
          <tbody>
            {(nist?.controls || []).map((c) => (
              <tr key={c.id} data-testid={`nist-row-${c.id}`}>
                <td className="font-mono text-xs">{c.id}</td>
                <td><span className="pill pill-slate" title={c.family}>{nistFamilyName(c.family)}</span></td>
                <td className="text-sm">{c.name}</td>
                <td className="text-xs text-slate-600">{c.implementation}</td>
                <td>
                  {c.implemented ? (
                    <span className="inline-flex items-center gap-1 text-emerald-600 text-xs"><Check className="h-3 w-3" /> implemented</span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-amber-600 text-xs"><AlertTriangle className="h-3 w-3" /> partial</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const Metric = ({ label, value, good, bad, testid }) => (
  <div data-testid={testid} className={`p-3 rounded border ${bad ? "border-red-300 bg-red-50" : good ? "border-emerald-300 bg-emerald-50" : "border-slate-200"}`}>
    <div className="text-xs text-slate-500">{label}</div>
    <div className="text-2xl font-semibold tabular-nums">{value}</div>
  </div>
);
