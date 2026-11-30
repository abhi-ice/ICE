// Bucket H Phase 3 (2026-05-08) -- Project Access page.
//
// Admin / PM management of project_members rows. Two-pane layout:
// left = project list, right = member list for the selected project.
// Adds/removes/role-changes flow through the project_members router
// which audit-logs PROJECT_MEMBER_ADDED / REMOVED / ROLE_CHANGED.
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Users, Plus, Trash2, ShieldCheck, AlertCircle, ChevronRight, Mail } from "lucide-react";
import api from "../lib/api";
import { toast } from "../components/ui/sonner";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import FieldLabel from "../components/forms/FieldLabel";
// CPM Part G (2026-05-15) -- added_at displayed MM/DD/YYYY.
import { formatDateDisplay } from "../lib/dateUtil";
import { confirmAction } from "../lib/confirmAction";
// Per-project access (2026-11-16): "before you switch it on" report.
import AccessReport from "../components/team/AccessReport";
// 11/30/2026 regression: same role rules as the server, plain role names.
import { useCurrentUser } from "../lib/drPermissions";
import {
  canInviteTeammates, canSeeAccessReport, canManageMembersOf, roleName,
} from "../lib/rolePermissions";

// Bucket J Phase 3 (2026-05-11) -- specialty roles join the dropdown.
// submittal_tech + scheduling_engineer carry write power on their
// specialty surfaces; everywhere else they're read-only.
// Values match ProjectMemberRole in backend/models.py; labels are plain
// words (the short name in the member list comes from roleName).
const ROLES = [
  { value: "pm",                  label: "Project manager (everything, including who has access)" },
  { value: "super",               label: "Superintendent" },
  { value: "foreman",             label: "Foreman" },
  { value: "viewer",              label: "Viewer (read only)" },
  { value: "submittal_tech",      label: "Submittal technician (can change submittals only)" },
  { value: "scheduling_engineer", label: "Scheduling engineer (can change the schedule only)" },
];

const ROLE_PILL = {
  pm:                  "bg-blue-100 text-blue-900",
  super:               "bg-emerald-100 text-emerald-900",
  foreman:             "bg-amber-100 text-amber-900",
  viewer:              "bg-slate-100 text-slate-700",
  submittal_tech:      "bg-violet-100 text-violet-900",
  scheduling_engineer: "bg-sky-100 text-sky-900",
};

export default function ProjectAccess() {
  const navigate = useNavigate();
  const user = useCurrentUser();
  // Inviting new people and the per-project access check are for admins with
  // access to every project (the server refuses everyone else), so other
  // roles never call or see them.
  const canInvite = canInviteTeammates(user);
  const showAccessReport = canSeeAccessReport(user);
  const [projects, setProjects] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [members, setMembers] = useState(null);   // {project_id, project_name, members:[]}
  const [eligible, setEligible] = useState([]);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [error, setError] = useState(null);
  const [addOpen, setAddOpen] = useState(false);

  const loadProjects = async () => {
    setLoadingProjects(true); setError(null);
    try {
      const r = await api.get(`/projects`);
      const list = Array.isArray(r.data) ? r.data : [];
      setProjects(list);
      if (list.length && !selectedId) setSelectedId(list[0].id);
    } catch (e) {
      setError(e.response?.data?.detail || "Couldn't load projects");
    } finally { setLoadingProjects(false); }
  };
  useEffect(() => { loadProjects(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMembers = async (pid) => {
    if (!pid) { setMembers(null); return; }
    setLoadingMembers(true); setError(null);
    try {
      const m = await api.get(`/projects/${pid}/members`);
      setMembers(m.data);
      // The people who could be added are only asked for when the user may
      // manage this project's members (the server refuses everyone else).
      let e = { data: [] };
      if (canManageMembersOf(user, m.data?.members)) {
        e = await api.get(`/projects/${pid}/eligible-members`).catch(() => ({ data: [] }));
      }
      setEligible(Array.isArray(e.data) ? e.data : []);
    } catch (e) {
      setError(e.response?.data?.detail || "Couldn't load members");
      setMembers(null);
    } finally { setLoadingMembers(false); }
  };
  // Reload when the project changes, or when the signed-in user (and so what
  // they may manage) changes.
  useEffect(() => { loadMembers(selectedId); }, [selectedId, user?.id, user?.role]); // eslint-disable-line react-hooks/exhaustive-deps

  const onAddMember = async (userId, role) => {
    try {
      await api.post(`/projects/${selectedId}/members`, {
        project_id: selectedId, user_id: userId, role_on_project: role,
      });
      toast.success("Member added");
      setAddOpen(false);
      loadMembers(selectedId);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Add failed");
    }
  };

  const onRemove = async (member) => {
    // pt.37: themed modal (was window.confirm).
    const ok = await confirmAction({
      title: "Remove member?",
      message: `${member.user_full_name || member.user_email} will lose access to this project. They keep their organization membership.`,
      confirmText: "Remove member",
    });
    if (!ok) return;
    try {
      await api.delete(`/projects/${selectedId}/members/${member.user_id}`);
      toast.success("Member removed");
      loadMembers(selectedId);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Remove failed");
    }
  };

  const onChangeRole = async (member, newRole) => {
    if (newRole === member.role_on_project) return;
    try {
      await api.patch(`/projects/${selectedId}/members/${member.user_id}`, {
        role_on_project: newRole,
      });
      toast.success("Role updated");
      loadMembers(selectedId);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Role change failed");
    }
  };

  const canManage = !!members && canManageMembersOf(user, members.members);

  return (
    /* pt.36: dropped p-4 sm:p-6 -- AppLayout main already pads p-6.
       Earlier pt.35 sweep only caught `p-6`; the `p-4 sm:p-6` and
       similar variants escaped the grep. */
    <div data-testid="project-access-page">
      <header className="mb-4 flex items-center gap-2 max-md:flex-wrap">
        <ShieldCheck className="h-5 w-5 text-slate-700" />
        <h1 className="text-xl font-semibold text-slate-800">Project Access</h1>
        <span className="ml-2 text-xs text-slate-500 max-md:hidden">
          Manage who can see and act on each project. Admins and project managers only.
        </span>
        <span className="flex-1" />
        {/* pt.69: "Add member" only grants EXISTING org users access to a
            project. To bring a NEW person into the org, you invite them on the
            Team page — this shortcut routes there. Only shown to those who
            may invite (admins with access to every project). */}
        {canInvite && (
        <button data-testid="pa-send-invite" onClick={() => navigate("/team")}
          title="Invite a new teammate to your company (Team page)"
          className="sbtn sbtn-sm sbtn-secondary shrink-0">
          <Mail className="h-3.5 w-3.5" /> Send invite
        </button>
        )}
      </header>

      {error && (
        <div data-testid="pa-error" className="mb-3 p-3 bg-rose-50 border border-rose-200 rounded text-sm flex items-center gap-2">
          <AlertCircle className="h-4 w-4 text-rose-600 shrink-0" />
          <div className="flex-1 text-rose-900">{error}</div>
          <button onClick={() => { loadProjects(); if (selectedId) loadMembers(selectedId); }}
            className="h-7 px-3 rounded bg-rose-600 text-white text-xs hover:bg-rose-700">
            Retry
          </button>
        </div>
      )}

      {showAccessReport && (
      <AccessReport
        onChanged={(pid) => { if (pid && pid === selectedId) loadMembers(selectedId); }}
        onSelectProject={(pid) => setSelectedId(pid)} />
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Projects list (left) */}
        <div className="md:col-span-1 bg-white border border-slate-200 rounded">
          <div className="p-2 border-b border-slate-100 font-medium text-sm flex items-center gap-1">
            <Users className="h-4 w-4 text-slate-500" /> Projects
          </div>
          {loadingProjects ? (
            <div className="p-3 text-xs text-slate-500">Loading…</div>
          ) : !projects.length ? (
            <div data-testid="pa-empty-projects" className="p-3 text-xs text-slate-500">
              No projects yet.
            </div>
          ) : (
            <ul className="text-sm">
              {projects.map((p) => (
                <li key={p.id}>
                  <button data-testid={`pa-project-${p.id}`}
                    onClick={() => setSelectedId(p.id)}
                    className={`w-full text-left px-3 py-2 max-md:min-h-[44px] border-b border-slate-100 flex items-center justify-between hover:bg-slate-50 ${
                      selectedId === p.id ? "bg-blue-50 border-l-2 border-l-blue-600" : ""
                    }`}>
                    <span className="truncate">{p.name}</span>
                    <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Members of selected project (right) */}
        <div className="md:col-span-2 bg-white border border-slate-200 rounded">
          {!selectedId ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Select a project to manage its members.
            </div>
          ) : loadingMembers ? (
            <div className="p-3 text-xs text-slate-500">Loading members…</div>
          ) : !members ? null : (
            <>
              <div className="p-3 border-b border-slate-100 flex items-center justify-between">
                <div className="font-medium text-sm">{members.project_name}</div>
                {canManage && (
                <Button data-testid="pa-add-trigger" onClick={() => setAddOpen(true)}
                  className="bg-blue-600 hover:bg-blue-700 h-8 max-md:min-h-[44px] px-3 text-xs gap-1">
                  Add member
                </Button>
                )}
              </div>
              {!members.members.length ? (
                <div data-testid="pa-empty-members" className="p-6 text-center text-sm text-slate-500">
                  {canManage
                    ? <>No members yet. Click <strong>Add member</strong> to grant access.</>
                    : "No members yet."}
                </div>
              ) : (
                <>
                {/* Phone (<768px): one card per member, so nothing scrolls
                    sideways. The table below is unchanged from 768px up. */}
                <ul className="md:hidden divide-y divide-slate-100" data-testid="pa-member-cards">
                  {members.members.map((m) => (
                    <li key={m.id} data-testid={`pa-member-card-${m.user_id}`} className="p-3 flex items-start gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="font-medium text-slate-800 break-words [overflow-wrap:anywhere]">
                          {m.user_full_name || m.user_email}
                        </div>
                        {m.user_full_name && m.user_email && (
                          <div className="text-xs text-slate-500 break-all">{m.user_email}</div>
                        )}
                        <MemberRole member={m} canManage={canManage} onChangeRole={onChangeRole}
                          testid={`pa-role-m-${m.user_id}`} className="w-full" />
                        <div className="text-xs text-slate-500">Added {formatDateDisplay(m.added_at)}</div>
                      </div>
                      {canManage && (
                        <RemoveButton member={m} onRemove={onRemove} testid={`pa-remove-m-${m.user_id}`} />
                      )}
                    </li>
                  ))}
                </ul>
                <div className="max-md:hidden">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 border-b border-slate-200 text-xs">
                    <tr>
                      <th className="p-2 text-left">User</th>
                      <th className="p-2 text-left">Role on project</th>
                      <th className="p-2 text-left">Added</th>
                      <th className="p-2"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {members.members.map((m) => (
                      <tr key={m.id} data-testid={`pa-member-${m.user_id}`}
                        className="border-b border-slate-100">
                        <td className="p-2">
                          <div className="font-medium text-slate-800">{m.user_full_name || m.user_email}</div>
                          <div className="text-xs text-slate-500">{m.user_email}</div>
                        </td>
                        <td className="p-2">
                          <MemberRole member={m} canManage={canManage} onChangeRole={onChangeRole}
                            testid={`pa-role-${m.user_id}`} />
                        </td>
                        <td className="p-2 font-mono text-xs text-slate-500">
                          {formatDateDisplay(m.added_at)}
                        </td>
                        <td className="p-2 text-right">
                          {canManage && (
                            <RemoveButton member={m} onRemove={onRemove} testid={`pa-remove-${m.user_id}`} />
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {/* Add member dialog */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Add member</DialogTitle></DialogHeader>
          <AddMemberForm eligible={eligible} onAdd={onAddMember}
            onCancel={() => setAddOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  );
}

// The member's role on the project: a picker for those who may change it,
// plain text for everyone else. Options show plain role names.
function MemberRole({ member, canManage, onChangeRole, testid, className = "" }) {
  const value = member.role_on_project;
  if (!canManage) {
    return (
      <span data-testid={testid}
        className={`inline-block px-2 py-0.5 rounded text-xs ${ROLE_PILL[value] || "bg-slate-100 text-slate-700"}`}>
        {roleName(value)}
      </span>
    );
  }
  const known = ROLES.some((r) => r.value === value);
  return (
    <select data-testid={testid} aria-label="Role on project"
      value={value}
      onChange={(e) => onChangeRole(member, e.target.value)}
      className={`h-7 max-md:min-h-[44px] px-2 rounded text-xs border ${ROLE_PILL[value] || ""} ${className}`}>
      {!known && value && <option value={value}>{roleName(value)}</option>}
      {ROLES.map((r) => <option key={r.value} value={r.value}>{roleName(r.value)}</option>)}
    </select>
  );
}

function RemoveButton({ member, onRemove, testid }) {
  return (
    <button data-testid={testid} type="button"
      onClick={() => onRemove(member)}
      aria-label="Remove member"
      className="h-7 w-7 max-md:min-h-[44px] max-md:min-w-[44px] grid place-items-center rounded hover:bg-rose-50 text-rose-500 shrink-0"
      title="Remove member">
      <Trash2 className="h-3.5 w-3.5" />
    </button>
  );
}

function AddMemberForm({ eligible, onAdd, onCancel }) {
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState("viewer");
  return (
    <div className="space-y-3 text-sm">
      <div>
        <FieldLabel required className="field-label">Person</FieldLabel>
        {!eligible.length ? (
          <div className="text-xs text-slate-500 italic">
            Everyone in the company is already a member of this project.
          </div>
        ) : (
          <select data-testid="pa-add-user" value={userId}
            onChange={(e) => setUserId(e.target.value)}
            className="w-full h-9 px-2 rounded border border-slate-300 bg-white text-sm">
            <option value="">Pick a person…</option>
            {eligible.map((u) => (
              <option key={u.id} value={u.id}>
                {u.full_name || u.email}{u.role ? ` (${roleName(u.role)})` : ""}
              </option>
            ))}
          </select>
        )}
      </div>
      <div>
        <FieldLabel required className="field-label">Role on project</FieldLabel>
        <select data-testid="pa-add-role" value={role}
          onChange={(e) => setRole(e.target.value)}
          className="w-full h-9 px-2 rounded border border-slate-300 bg-white text-sm">
          {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
      </div>
      <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
        <button onClick={onCancel}
          className="h-9 px-3 rounded border border-slate-200 bg-white text-sm hover:bg-slate-50">
          Cancel
        </button>
        <Button data-testid="pa-add-submit" onClick={() => onAdd(userId, role)}
          disabled={!userId} className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50">
          Add
        </Button>
      </div>
    </div>
  );
}
