/** Team page — invite + revoke + member roster (admin only). */
import { useEffect, useState, useCallback } from "react";
import api from "../lib/api";
import { toast } from "../components/ui/sonner";
import { Users, Mail, Trash2, Copy, ShieldAlert, KeyRound, AlertTriangle } from "lucide-react";
import { confirmAction } from "../lib/confirmAction";
import { deleteWithUndo } from "../lib/deleteWithUndo";
import FieldLabel from "../components/forms/FieldLabel";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import ProjectChecklist from "../components/team/ProjectChecklist";
import { roleName } from "../lib/rolePermissions";
import { formatDateTimeDisplay } from "../lib/dateUtil";

// A stored time as the viewer's local date, MM/DD/YYYY.
const localDate = (v) => (v ? formatDateTimeDisplay(v).slice(0, 10) : "—");

// Bug #38 fix (2026-05-13): expanded to include the specialty roles
// added by migration 015 (submittal_tech + scheduling_engineer) and
// the older `pe` role (Professional Engineer). Each entry is
// {value, label} so the dropdown can render human-readable text
// while the form posts the canonical role value.
//
// Kept in sync with InviteCreate.role Literal in backend/models.py.
//
// Day-1 audit findings 24/30 (2026-10-25): the form now defaults to
// "super" (the least-surprising role for a field hire), Superintendent is
// listed first, and labels say what each role can do. Values unchanged.
const DEFAULT_INVITE_ROLE = "super";
const ROLES = [
  { value: "super",                label: "Superintendent (field)" },
  { value: "foreman",              label: "Foreman (field)" },
  { value: "pm",                   label: "Project manager (can approve)" },
  { value: "admin",                label: "Admin (full control)" },
  { value: "viewer",               label: "Viewer (read-only)" },
  { value: "pe",                   label: "Professional engineer" },
  { value: "submittal_tech",       label: "Submittal technician" },
  { value: "scheduling_engineer",  label: "Scheduling engineer" },
];

// Per-project access (2026-11-16): an admin either sees every project
// ("all", the default) or only the projects ticked for them ("assigned").
// Everyone else always works on the projects they are assigned to.
const EMPTY_DRAFT = { email: "", role: DEFAULT_INVITE_ROLE, access_scope: "all", project_ids: [] };

function errorText(ex, fallback) {
  // A 422 detail is a list of objects; rendering it raw would crash the
  // toast, so only show plain strings.
  const detail = ex?.response?.data?.detail;
  return typeof detail === "string" && detail ? detail : fallback;
}

function accessLabel(m) {
  if ((m.role || "").toLowerCase() === "admin" && (m.access_scope || "all") === "all") return "All projects";
  const n = m.project_count || 0;
  return n === 1 ? "1 project" : `${n} projects`;
}

export default function Team() {
  const [me, setMe] = useState(null);
  const [members, setMembers] = useState([]);
  const [invites, setInvites] = useState([]);
  const [projects, setProjects] = useState([]);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(null);   // member whose access is being edited

  const reload = useCallback(async () => {
    try {
      const [{ data: u }, { data: m }, { data: i }] = await Promise.all([
        api.get("/auth/me"),
        api.get("/team/members"),
        api.get("/team/invites"),
      ]);
      setMe(u); setMembers(m); setInvites(i);
      // Projects for the invite / access tick lists (used by admins with
      // access to all projects; a failure just leaves the lists empty).
      api.get("/projects").then((r) => setProjects(Array.isArray(r.data) ? r.data : [])).catch(() => {});
    } catch (e) {
      toast.error(e.response?.data?.detail || "Failed to load team");
    }
  }, []);
  useEffect(() => { reload(); }, [reload]);

  const isAdmin = (me?.role || "").toLowerCase() === "admin";
  // Company-wide controls (invite, revoke, remove, change access) stay with
  // admins who have access to all projects.
  const isFullAdmin = isAdmin && (me?.access_scope || "all") === "all";
  const draftIsAdmin = draft.role === "admin";
  const draftLimited = !draftIsAdmin || draft.access_scope === "assigned";
  const inviteUrl = (code) => `${window.location.origin}/accept-invite?code=${encodeURIComponent(code)}`;

  const sendInvite = async (e) => {
    e.preventDefault();
    if (!draft.email) return;
    setBusy(true);
    try {
      const body = {
        email: draft.email,
        role: draft.role,
        access_scope: draftIsAdmin ? draft.access_scope : "assigned",
        project_ids: draftLimited ? draft.project_ids : [],
      };
      const { data } = await api.post("/team/invites", body);
      const code = data.invite?.code;
      const invitee = data.invite?.email || draft.email;
      if (data.already_existed) {
        // Findings 24/26/30: re-sending to an address with a pending invite
        // now applies the role just picked and re-sends the email (same
        // code). Say which role the invite carries and whether it went out.
        const keptRole = data.invite?.role;
        const keptLabel = ROLES.find((r) => r.value === keptRole)?.label || keptRole;
        // The pending invite also keeps its project access. Invites made
        // before per-project access carry no scope: admins then get every
        // project, everyone else none.
        const keptScope = keptRole === "admin" ? (data.invite?.access_scope || "all") : "assigned";
        const keptProjects = keptScope === "all" ? [] : [...(data.invite?.project_ids || [])].sort();
        const pickedProjects = [...body.project_ids].sort();
        const accessDiffers = keptRole === draft.role && (
          keptScope !== body.access_scope
          || keptProjects.join("|") !== pickedProjects.join("|"));
        if (accessDiffers) {
          toast.info(
            `This person already has a pending invite with different project access (code ${code}). The original invite and its access were kept. To change the access, revoke that invite below, then send a new one.`,
          );
        } else if (keptRole && keptRole !== draft.role) {
          // Older server that kept the original role.
          toast.info(
            `This person already has a pending invite as ${keptLabel} (code ${code}). To change the role, revoke that invite below, then send a new one.`,
          );
        } else if (data.email_sent) {
          toast.success(`Invite sent again to ${invitee}${keptLabel ? ` as ${keptLabel}` : ""} (same code ${code}).`);
        } else if (data.email_sent === false) {
          const reason = data.email_error ? ` (${data.email_error})` : "";
          toast.error(
            `Invite updated${keptLabel ? ` to ${keptLabel}` : ""} but the email did not go out${reason}. Copy the link from the table below to share it yourself.`,
          );
        } else {
          toast.info(`Pending invite re-used (code ${code}).`);
        }
      } else if (data.email_sent) {
        // Bug #47 (2026-05-14): SendGrid delivery succeeded.
        toast.success(`Invite emailed to ${invitee}.`);
      } else {
        // Bug #47 (2026-05-14): email delivery failed (provider error,
        // disabled provider, or missing API key). The invite_code is
        // still persisted -- admin can copy the link from the table
        // below and share manually.
        const reason = data.email_error
          ? ` (${data.email_error})`
          : "";
        toast.error(
          `Invite created but email failed${reason}. Copy the link from the table below to share manually.`,
        );
      }
      setDraft(EMPTY_DRAFT);
      reload();
    } catch (ex) {
      toast.error(errorText(ex, "Invite did not go through. Check the email address and try again."));
    } finally { setBusy(false); }
  };

  const revoke = (id) => {
    // pt.37: Tier-1 toast + Undo (was window.confirm). Cheap — the
    // user can re-send the invite from the same form in seconds.
    deleteWithUndo({
      label: "Pending invite revoked",
      onCommit: async () => {
        try { await api.delete(`/team/invites/${id}`); reload(); }
        catch (e) { toast.error(e.response?.data?.detail || "Revoke failed"); }
      },
    });
  };

  const remove = async (id) => {
    // pt.37: themed modal (was window.confirm). Higher stakes than
    // revoking an invite — removing an active member is something
    // we want the admin to pause and confirm.
    const ok = await confirmAction({
      title: "Remove this member from your organization?",
      message: "They will lose access immediately. Their historical records (DRs, RFIs, audit rows) stay intact and attributed to them.",
      confirmText: "Remove member",
    });
    if (!ok) return;
    try { await api.delete(`/team/members/${id}`); toast.success("Member removed"); reload(); }
    catch (e) { toast.error(errorText(e, "Remove failed")); }
  };

  return (
    <div data-testid="team-page" className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold flex items-center gap-2"><Users className="h-5 w-5" /> Team</h1>
        <p className="text-sm text-muted-foreground page-desc">Members of your organization. Admins can invite teammates and revoke pending invites.</p>
      </div>

      {/* Invite form (admins with access to all projects) */}
      {isFullAdmin ? (
        <form data-testid="team-invite-form" onSubmit={sendInvite} className="surface p-4 flex flex-wrap gap-3 items-end">
          <div className="grow min-w-[240px]">
            <FieldLabel required className="field-label">Email to invite</FieldLabel>
            <input data-testid="invite-email-input" type="email" required value={draft.email}
              onChange={(e) => setDraft({ ...draft, email: e.target.value })}
              placeholder="teammate@yourcompany.com"
              className="w-full h-9 px-3 rounded border border-slate-200 text-sm" />
          </div>
          <div>
            <div className="field-label">Role</div>
            <select data-testid="invite-role-select" value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })}
              className="h-9 px-2 rounded border border-slate-200 text-sm">
              {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </div>
          <button data-testid="send-invite-btn" type="submit"
            disabled={busy || (draftIsAdmin && draftLimited && !draft.project_ids.length)}
            className="h-9 px-4 rounded bg-blue-600 text-white text-sm hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1">
            <Mail className="h-4 w-4" /> Send invite
          </button>
          {/* Which projects the new person can use. Full width under the
              email / role row, so that row looks the same as before. */}
          <div className="basis-full min-w-0" data-testid="invite-access">
            {draftIsAdmin && (
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm mb-2">
                <label className="inline-flex items-center gap-2 max-md:min-h-[44px] cursor-pointer">
                  <input type="radio" name="invite-scope" data-testid="invite-scope-all"
                    checked={draft.access_scope !== "assigned"}
                    onChange={() => setDraft({ ...draft, access_scope: "all" })} />
                  All projects <span className="text-xs text-slate-500">(including new ones)</span>
                </label>
                <label className="inline-flex items-center gap-2 max-md:min-h-[44px] cursor-pointer">
                  <input type="radio" name="invite-scope" data-testid="invite-scope-assigned"
                    checked={draft.access_scope === "assigned"}
                    onChange={() => setDraft({ ...draft, access_scope: "assigned" })} />
                  Only specific projects
                </label>
              </div>
            )}
            {draftLimited && (
              <div>
                <div className="field-label">
                  {draftIsAdmin ? "Projects this admin manages" : "Projects this person can use (recommended)"}
                </div>
                <ProjectChecklist projects={projects} value={draft.project_ids}
                  onChange={(ids) => setDraft({ ...draft, project_ids: ids })}
                  testid="invite-projects" />
                {!draft.project_ids.length && (
                  <div data-testid="invite-no-projects-warning"
                    className="mt-1 text-xs text-amber-700 flex items-start gap-1">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                    {draftIsAdmin
                      ? "No project ticked. This admin will not see any project until you tick at least one."
                      : "No project ticked. Once per-project access is switched on, this person will not see any project until you assign one (here or on the Project Access page)."}
                  </div>
                )}
              </div>
            )}
          </div>
        </form>
      ) : (
        <div className="surface p-4 text-sm text-slate-500 flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-amber-600" /> Only admins with access to all projects can invite teammates.
        </div>
      )}

      {/* Members */}
      <div className="surface p-4" data-testid="members-table">
        <div className="font-medium mb-2">Members ({members.length})</div>
        {/* crud-list-table-wrap: compact cards on phones (Name headline;
            Email/Role/Access/Joined meta; buttons on their own line). Inert >=768px. */}
        <div className="crud-list-table-wrap">
        <table className="dense-table w-full">
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Access</th><th>Joined</th><th></th></tr></thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.id} data-testid={`member-${m.id}`}>
                <td className="col-primary" data-label="Name">{m.full_name}</td>
                <td className="text-xs text-slate-600" data-label="Email">{m.email}</td>
                <td data-label="Role"><span className="pill pill-slate" data-testid={`member-role-${m.id}`}>{roleName(m.role) || "—"}</span></td>
                <td className="text-xs text-slate-600" data-label="Access" data-testid={`member-access-${m.id}`}>{accessLabel(m)}</td>
                <td className="text-xs text-slate-500" data-label="Joined">{localDate(m.created_at)}</td>
                <td className="text-right col-fullwidth whitespace-nowrap">
                  {isFullAdmin && (
                    <button data-testid={`edit-access-${m.id}`} onClick={() => setEditing(m)}
                      className="text-blue-600 hover:bg-blue-50 px-2 py-1 rounded text-xs inline-flex items-center gap-1 max-md:min-h-[44px]">
                      <KeyRound className="h-3.5 w-3.5" /> Access
                    </button>
                  )}
                  {isFullAdmin && m.id !== me?.id && (
                    <button data-testid={`remove-member-${m.id}`} onClick={() => remove(m.id)}
                      className="text-red-600 hover:bg-red-50 px-2 py-1 rounded text-xs inline-flex items-center gap-1 max-md:min-h-[44px]">
                      <Trash2 className="h-3.5 w-3.5" /> Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!members.length && <tr><td colSpan="6" className="text-center py-4 text-sm text-slate-500">No members yet.</td></tr>}
          </tbody>
        </table>
        </div>
      </div>

      {/* Invites */}
      <div className="surface p-4" data-testid="invites-table">
        <div className="font-medium mb-2">Invites ({invites.length})</div>
        {/* crud-list-table-wrap: compact cards on phones (Email headline;
            Role/Status/Code/copy/Sent meta; Revoke on its own line). Inert >=768px. */}
        <div className="crud-list-table-wrap">
        <table className="dense-table w-full">
          <thead><tr><th>Email</th><th>Role</th><th>Access</th><th>Status</th><th>Code</th><th>Invite link</th><th>Sent</th><th></th></tr></thead>
          <tbody>
            {invites.map((i) => (
              <tr key={i.id} data-testid={`invite-${i.id}`}>
                <td className="text-xs col-primary" data-label="Email">{i.email}</td>
                <td data-label="Role"><span className="pill pill-slate" data-testid={`invite-role-${i.id}`}>{roleName(i.role) || "—"}</span></td>
                <td className="text-xs text-slate-600" data-label="Access" data-testid={`invite-access-${i.id}`}>
                  {i.status === "pending"
                    ? accessLabel({ ...i, project_count: (i.project_ids || []).length })
                    : "—"}
                </td>
                <td data-label="Status"><span className={`pill ${i.status === "pending" ? "pill-blue" : i.status === "accepted" ? "pill-green" : "pill-slate"}`}>{i.status}</span></td>
                <td className="font-mono text-xs" data-label="Code">{i.code}</td>
                <td data-label="Link">
                  {i.status === "pending" && i.code && (
                    <button data-testid={`copy-link-${i.id}`} onClick={() => { navigator.clipboard.writeText(inviteUrl(i.code)); toast.success("Link copied"); }}
                      className="inline-flex items-center gap-1 text-xs text-blue-600 hover:underline">
                      <Copy className="h-3 w-3" /> copy
                    </button>
                  )}
                </td>
                <td className="text-xs text-slate-500" data-label="Sent">{localDate(i.invited_at)}</td>
                <td className="text-right col-fullwidth">
                  {isFullAdmin && i.status === "pending" && (
                    <button data-testid={`revoke-invite-${i.id}`} onClick={() => revoke(i.id)}
                      className="text-red-600 hover:bg-red-50 px-2 py-1 rounded text-xs">Revoke</button>
                  )}
                </td>
              </tr>
            ))}
            {!invites.length && <tr><td colSpan="7" className="text-center py-4 text-sm text-slate-500">No invites yet.</td></tr>}
          </tbody>
        </table>
        </div>
      </div>

      <Dialog open={!!editing} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Access for {editing?.full_name || editing?.email}</DialogTitle></DialogHeader>
          {editing && (
            <MemberAccessForm member={editing} projects={projects}
              onCancel={() => setEditing(null)}
              onSaved={() => { setEditing(null); reload(); }} />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

// Edit one member's role, admin scope and project list. Saves through
// PATCH /team/members/{id}/access; the server refuses (409) to leave the
// company with no admin who has access to all projects, and that message
// is shown as it comes.
function MemberAccessForm({ member, projects, onCancel, onSaved }) {
  const [role, setRole] = useState(member.role || "super");
  const [scope, setScope] = useState(member.access_scope || (member.role === "admin" ? "all" : "assigned"));
  const [projectIds, setProjectIds] = useState(member.project_ids || []);
  const [saving, setSaving] = useState(false);
  const isAdminRole = role === "admin";
  const limited = !isAdminRole || scope === "assigned";

  const save = async () => {
    setSaving(true);
    try {
      const body = {};
      if (role !== member.role) body.role = role;
      if (isAdminRole) body.access_scope = scope;
      if (limited) body.project_ids = projectIds;
      await api.patch(`/team/members/${member.id}/access`, body);
      toast.success("Access updated");
      onSaved();
    } catch (ex) {
      toast.error(errorText(ex, "Access was not changed. Try again."));
    } finally { setSaving(false); }
  };

  return (
    <div className="space-y-3 text-sm" data-testid="member-access-form">
      <div>
        <div className="field-label">Role</div>
        <select data-testid="access-role-select" value={role} onChange={(e) => setRole(e.target.value)}
          className="w-full h-9 max-md:min-h-[44px] px-2 rounded border border-slate-200 text-sm">
          {/* A role the invite list does not offer (for example px) is
              still shown, so the select matches what is saved. */}
          {!ROLES.some((r) => r.value === member.role) && member.role && (
            <option value={member.role}>{member.role}</option>
          )}
          {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
      </div>
      {isAdminRole && (
        <div className="flex flex-col gap-1">
          <label className="inline-flex items-center gap-2 max-md:min-h-[44px] cursor-pointer">
            <input type="radio" name="access-scope" data-testid="access-scope-all"
              checked={scope !== "assigned"} onChange={() => setScope("all")} />
            All projects <span className="text-xs text-slate-500">(including new ones)</span>
          </label>
          <label className="inline-flex items-center gap-2 max-md:min-h-[44px] cursor-pointer">
            <input type="radio" name="access-scope" data-testid="access-scope-assigned"
              checked={scope === "assigned"} onChange={() => setScope("assigned")} />
            Only specific projects
          </label>
        </div>
      )}
      {limited && (
        <div>
          <div className="field-label">Projects</div>
          <ProjectChecklist projects={projects} value={projectIds} onChange={setProjectIds}
            testid="access-projects" />
          {!projectIds.length && (
            <div className="mt-1 text-xs text-amber-700 flex items-start gap-1">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              {isAdminRole
                ? "No project ticked. This admin will not see any project until you tick at least one."
                : "No project ticked: once per-project access is on, this person will not see any project."}
            </div>
          )}
        </div>
      )}
      <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
        <button type="button" onClick={onCancel}
          className="h-9 px-3 max-md:min-h-[44px] rounded border border-slate-200 bg-white text-sm hover:bg-slate-50">
          Cancel
        </button>
        <button type="button" data-testid="access-save" onClick={save}
          disabled={saving || (isAdminRole && scope === "assigned" && !projectIds.length)}
          className="h-9 px-4 max-md:min-h-[44px] rounded bg-blue-600 text-white text-sm hover:bg-blue-700 disabled:opacity-50">
          Save
        </button>
      </div>
    </div>
  );
}
