// Resources — generic CRUD pages for crews/equipment/people/certifications.
// Each one uses the CrudList component with a config below.
import { useEffect, useState } from "react";
import CrudList from "../components/CrudList";
import { useProjects } from "../lib/projects";
import api from "../lib/api";
import { useRolePermissions } from "../lib/rolePermissions";
import { formatDateDisplay } from "../lib/dateUtil";

export const RESOURCES_VIEW_ONLY_TEXT = "View only — your role can't add or change these records.";

// Regression 12/08/2026 #23: the read-only viewer saw Add crew / equipment /
// people and the edit forms, which the server refuses. For that role the
// list is shown without the Add, Edit and Delete buttons.
export function resourceWriteProps(isReadOnly, entity) {
  if (isReadOnly) {
    return {
      createEndpoint: null, patchEndpoint: null, deleteEndpoint: null,
      extraActions: (
        <span data-testid={`${entity}-view-only`} className="text-xs text-slate-500">
          {RESOURCES_VIEW_ONLY_TEXT}
        </span>
      ),
    };
  }
  return {
    createEndpoint: `/${entity}`,
    patchEndpoint: (r) => `/crud/${entity}/${r.id}`,
    deleteEndpoint: (r) => `/crud/${entity}/${r.id}`,
  };
}

function useResourceWriteProps(entity) {
  const { isReadOnly } = useRolePermissions();
  return resourceWriteProps(isReadOnly, entity);
}

const TRADE_OPTIONS = [
  "general", "concrete", "masonry", "steel", "framing", "drywall",
  "electrical", "plumbing", "hvac", "fire_protection", "roofing",
  "flooring", "painting", "ceilings", "landscaping", "civil",
].map((t) => ({ value: t, label: t.replace(/_/g, " ") }));

const PEOPLE_ROLE_OPTIONS = ["worker", "foreman", "superintendent", "pm", "engineer", "qc", "safety"].map((r) => ({ value: r, label: r.toUpperCase() }));

const EQUIPMENT_TYPES = [
  "excavator", "loader", "crane", "scaffold", "lift", "compressor",
  "pump", "generator", "welder", "saw", "drill", "general",
].map((t) => ({ value: t, label: t }));


export function CrewsPage() {
  // Bucket H Phase 4 fix #2 -- home_project_id dropdown sourced from
  // the tenant's project list. Static fetch on mount; updates are
  // rare so we don't bother re-loading on each form open.
  const writeProps = useResourceWriteProps("crews");
  const [projectOptions, setProjectOptions] = useState([
    { value: "", label: "(unassigned)" },
  ]);
  useEffect(() => {
    let cancelled = false;
    api.get(`/projects`)
      .then((r) => {
        if (cancelled) return;
        const list = Array.isArray(r.data) ? r.data : [];
        setProjectOptions([
          { value: "", label: "(unassigned)" },
          ...list.map((p) => ({ value: p.id, label: p.name || p.id.slice(0, 8) })),
        ]);
      })
      .catch(() => { /* keep the default; non-blocking */ });
    return () => { cancelled = true; };
  }, []);
  return (
    <CrudList
      title="Crews"
      subtitle="Self-perform and external crews. Each crew rolls up to a trade and has a target size."
      help="A crew is a group of workers organised by trade (e.g. 'Concrete Crew A — General contractor'). Tasks consume crews for cost forecasting and conflict detection. Use the assistant to add quickly: 'Create a new crew named Concrete Crew A, trade concrete, target size 6.'"
      listEndpoint="/crews"
      {...writeProps}
      testidPrefix="crews"
      columns={[
        { key: "name", label: "Name" },
        { key: "trade", label: "Trade" },
        { key: "target_size", label: "Target size" },
        // Bucket H Phase 4 -- supply-side fields surfaced in the table.
        { key: "default_headcount", label: "Default headcount",
          render: (r) => r.default_headcount ?? r.target_size },
        { key: "company_name", label: "Company",
          render: (r) => r.company_name || "—" },
        { key: "home_project_id", label: "Home project",
          render: (r) => r.home_project_id
            ? (projectOptions.find((o) => o.value === r.home_project_id)?.label
                || r.home_project_id.slice(0, 8))
            : "—" },
        { key: "status", label: "Status",
          render: (r) => <span className="pill pill-green capitalize">{r.status}</span> },
      ]}
      formFields={[
        { key: "crew_code", label: "Crew code", required: true, default: "" },
        { key: "name", label: "Crew name", required: true },
        { key: "trade", label: "Trade", type: "select", options: TRADE_OPTIONS, required: true },
        { key: "target_size", label: "Target size (workers)", type: "number", default: 4 },
        // Bucket H Phase 4 fix #2 -- resource-leveling supply fields.
        { key: "default_headcount",
          label: "Default headcount (defaults to target size if blank)",
          type: "number" },
        { key: "company_name",
          label: "Company name (external vendor; blank for self-perform)" },
        { key: "home_project_id", label: "Home project (pre-commitment)",
          type: "select", options: projectOptions },
        { key: "hourly_burdened_cost", label: "Hourly burdened cost (USD)", type: "number" },
        { key: "notes", label: "Notes", type: "textarea" },
      ]}
    />
  );
}

export function PeoplePage() {
  const writeProps = useResourceWriteProps("people");
  return (
    <CrudList
      title="People"
      subtitle="Individuals tracked for attendance, prevailing-wage rates, and certifications."
      help="People are individuals on the project (workers, foremen, superintendents, project managers, quality control, safety). Each can be linked to a crew, has a trade, and an hourly rate that drives cost forecasting. Quick add with the assistant: 'Add person John Doe, foreman, trade electrical, hourly rate 68 dollars.'"
      listEndpoint="/people"
      {...writeProps}
      testidPrefix="people"
      columns={[
        { key: "first_name", label: "First", render: (r) => `${r.first_name} ${r.last_name || ""}` },
        { key: "role", label: "Role" },
        { key: "trade", label: "Trade" },
        { key: "email", label: "Email" },
        { key: "phone", label: "Phone" },
        { key: "hourly_rate", label: "$/hr", render: (r) => r.hourly_rate ? `$${r.hourly_rate}` : "—" },
        { key: "employment_type", label: "Type" },
      ]}
      formFields={[
        { key: "first_name", label: "First name", required: true },
        { key: "last_name", label: "Last name", required: true },
        { key: "role", label: "Role", type: "select", options: PEOPLE_ROLE_OPTIONS },
        { key: "trade", label: "Trade", type: "select", options: TRADE_OPTIONS },
        { key: "email", label: "Email" },
        { key: "phone", label: "Phone" },
        { key: "hourly_rate", label: "Hourly rate (USD)", type: "number" },
        { key: "employment_type", label: "Employment type", type: "select", options: [{ value: "ft", label: "Full-time" }, { value: "pt", label: "Part-time" }, { value: "contractor", label: "Contractor" }], default: "ft" },
        { key: "union_local", label: "Union local" },
      ]}
    />
  );
}

export function EquipmentPage() {
  const writeProps = useResourceWriteProps("equipment");
  return (
    <CrudList
      title="Equipment"
      subtitle="Owned and rented equipment with hourly rates."
      help="Equipment is heavy machinery (excavator, crane, lift) or specialised tools (welder, saw). Each piece has an asset tag, type, and hourly rate. Whether a piece is owned or rented drives cost forecasting and the marketplace equipment rental postings."
      listEndpoint="/equipment"
      {...writeProps}
      testidPrefix="equipment"
      columns={[
        { key: "asset_tag", label: "Asset tag" },
        { key: "type", label: "Type" },
        { key: "manufacturer", label: "Manufacturer" },
        { key: "model", label: "Model" },
        { key: "year", label: "Year" },
        { key: "ownership", label: "Ownership", render: (r) => ({ owned: "Owned", rental: "Rental", leased: "Leased" }[r.ownership] || r.ownership || "—") },
        { key: "hourly_rate", label: "$/hr", render: (r) => r.hourly_rate ? `$${r.hourly_rate}` : "—" },
        { key: "status", label: "Status" },
      ]}
      formFields={[
        { key: "asset_tag", label: "Asset tag", required: true },
        { key: "type", label: "Type", type: "select", options: EQUIPMENT_TYPES, required: true },
        { key: "manufacturer", label: "Manufacturer" },
        { key: "model", label: "Model" },
        { key: "year", label: "Year", type: "number" },
        { key: "ownership", label: "Ownership", type: "select", options: [{ value: "owned", label: "Owned" }, { value: "rental", label: "Rental" }, { value: "leased", label: "Leased" }], default: "owned" },
        { key: "hourly_rate", label: "Hourly rate (USD)", type: "number" },
        { key: "daily_rate", label: "Daily rate (USD)", type: "number" },
      ]}
    />
  );
}

// Certifications held by people (regression 12/31/2026: the page was built
// for a catalog of certification kinds -- name, issuing body, validity --
// that the server never kept, so Add always failed and the columns stayed
// empty). The server keeps: person, certification type, issued and expiry
// dates, issuing authority and certificate number. Older records that used
// the catalog names (name, issuing_body) still show and edit.
const CERT_REMOVED_STATUSES = new Set(["archived", "deleted", "removed", "void", "voided"]);

export function personDisplayName(p) {
  if (!p) return "";
  const name = [p.first_name, p.last_name].filter((x) => x && String(x).trim()).join(" ").trim();
  return name || "Unnamed person";
}

/** Person choices for the form: this company's people who are not removed,
 *  sorted by name. */
export function certificationPersonOptions(people) {
  return (Array.isArray(people) ? people : [])
    .filter((p) => p && p.id && !CERT_REMOVED_STATUSES.has(String(p.status || "").toLowerCase()))
    .map((p) => ({ value: p.id, label: personDisplayName(p) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function certificationColumns(peopleById) {
  return [
    { key: "person_id", label: "Person",
      render: (r) => (r.person_id && peopleById[r.person_id]
        ? personDisplayName(peopleById[r.person_id])
        : (r.person_id ? "Person no longer listed" : "—")) },
    { key: "certification_type", label: "Certification",
      render: (r) => r.certification_type || r.name || "—" },
    { key: "issuing_authority", label: "Issued by",
      render: (r) => r.issuing_authority || r.issuing_body || "—" },
    { key: "certificate_number", label: "Certificate number",
      render: (r) => r.certificate_number || "—" },
    { key: "issued_date", label: "Issued",
      render: (r) => (r.issued_date ? formatDateDisplay(r.issued_date) : "—") },
    { key: "expires_date", label: "Expires",
      render: (r) => (r.expires_date ? formatDateDisplay(r.expires_date) : "—") },
  ];
}

export function certificationFormFields(personOptions) {
  return [
    { key: "person_id", label: "Person", type: "select", options: personOptions, required: true },
    { key: "certification_type", label: "Certification (for example OSHA 30)", required: true,
      readKeys: ["name"] },
    { key: "issued_date", label: "Issued date", type: "date", required: true },
    { key: "expires_date", label: "Expiry date", type: "date" },
    { key: "issuing_authority", label: "Issued by", readKeys: ["issuing_body"] },
    { key: "certificate_number", label: "Certificate number" },
  ];
}

export function CertificationsPage() {
  const writeProps = useResourceWriteProps("certifications");
  const [people, setPeople] = useState([]);
  useEffect(() => {
    let cancelled = false;
    api.get("/people")
      .then((r) => { if (!cancelled) setPeople(Array.isArray(r.data) ? r.data : []); })
      .catch(() => { /* the list still shows; names read "Person no longer listed" */ });
    return () => { cancelled = true; };
  }, []);
  const peopleById = Object.fromEntries(people.filter((p) => p && p.id).map((p) => [p.id, p]));
  return (
    <CrudList
      title="Certifications"
      subtitle="Trade certifications, OSHA cards and licences held by your people."
      help="Each certification belongs to one person on the People page: what it is (for example OSHA 30 or journeyman electrician licence), who issued it, its certificate number, and when it was issued and expires. Add the person on the People page first."
      listEndpoint="/certifications"
      {...writeProps}
      testidPrefix="certs"
      columns={certificationColumns(peopleById)}
      formFields={certificationFormFields(certificationPersonOptions(people))}
    />
  );
}

// Legacy compat — App.js routes pass kind="crews|equipment|people|certifications"
const PAGE_BY_KIND = {
  crews: CrewsPage,
  equipment: EquipmentPage,
  people: PeoplePage,
  certifications: CertificationsPage,
};
export default function ResourceList({ kind }) {
  const Component = PAGE_BY_KIND[kind] || CrewsPage;
  return <Component />;
}

// Availability stub — placeholder until calendar UI is built. Imported by App.js.
export function Availability() {
  return (
    <div data-testid="availability-page" className="space-y-3">
      <h1 className="text-2xl font-semibold tracking-tight">Resource availability</h1>
      <p className="text-sm text-slate-500 page-desc">Calendar view of crews and equipment availability — coming next iteration. For now use Crews / People pages to manage records and the AI copilot to query availability conflicts.</p>
    </div>
  );
}
