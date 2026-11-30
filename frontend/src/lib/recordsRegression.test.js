// 11/30/2026 staging regression: list page wording and who may change
// field issues, change orders and deliveries.
import { singularTitle, inSentence } from "./listLabels";
import { canWriteRecordKind } from "./recordPermissions";
import { isUrgentSubmittal } from "./submittalUrgency";
import { firstMissingRequired } from "./requiredFields";

describe("isUrgentSubmittal", () => {
  test("finished submittals are never urgent", () => {
    for (const status of ["approved", "approved_as_noted", "rejected", "closed"]) {
      expect(isUrgentSubmittal({ status, urgency_flag: true })).toBe(false);
    }
  });
  test("open late submittals stay urgent", () => {
    expect(isUrgentSubmittal({ status: "in_review", urgency_flag: true })).toBe(true);
    expect(isUrgentSubmittal({ status: "in_review", urgency_flag: false })).toBe(false);
    expect(isUrgentSubmittal({ status: "in_review", urgency_flag: true, superseded_by: "x" })).toBe(false);
  });
});

describe("singularTitle / inSentence", () => {
  test.each([
    ["Deliveries", "Delivery"],
    ["Field issues", "Field issue"],
    ["Change orders", "Change order"],
    ["RFIs", "RFI"],
    ["QC issues", "QC issue"],
    ["Safety events", "Safety event"],
    ["Specs", "Spec"],
    ["People", "People"],
    ["Availability", "Availability"],
    ["Certifications", "Certification"],
  ])("%s -> %s", (plural, single) => {
    expect(singularTitle(plural)).toBe(single);
  });

  test("never produces the old 'Deliverie'", () => {
    expect(singularTitle("Deliveries")).not.toMatch(/ie$/);
  });

  test("sentence form keeps short forms", () => {
    expect(inSentence("Field issue")).toBe("field issue");
    expect(inSentence("Delivery")).toBe("delivery");
    expect(inSentence("RFI")).toBe("RFI");
    expect(inSentence("QC issue")).toBe("QC issue");
  });
});

describe("canWriteRecordKind", () => {
  const u = (role) => ({ role });
  test("change orders: admin and project manager only", () => {
    expect(canWriteRecordKind("change-orders", u("admin"))).toBe(true);
    expect(canWriteRecordKind("change-orders", u("pm"))).toBe(true);
    expect(canWriteRecordKind("change-orders", u("px"))).toBe(true);
    for (const r of ["super", "foreman", "pe", "viewer", "submittal_tech", "scheduling_engineer", ""]) {
      expect(canWriteRecordKind("change-orders", u(r))).toBe(false);
    }
  });

  test("field issues and deliveries: field roles; viewer reads only", () => {
    for (const kind of ["work-items", "deliveries"]) {
      for (const r of ["admin", "pm", "px", "super", "pe", "foreman"]) {
        expect(canWriteRecordKind(kind, u(r))).toBe(true);
      }
      for (const r of ["viewer", "submittal_tech", "scheduling_engineer"]) {
        expect(canWriteRecordKind(kind, u(r))).toBe(false);
      }
    }
  });

  test("other lists unchanged", () => {
    expect(canWriteRecordKind("locations", u("viewer"))).toBe(true);
  });
});

describe("firstMissingRequired", () => {
  const fields = [
    { key: "title", label: "Title", required: true },
    { key: "description", label: "Description", type: "textarea", required: true },
    { key: "amount_usd", label: "Amount (USD)", type: "number" },
    { key: "flag", label: "Flag", type: "checkbox", required: true },
  ];
  test("names the first empty required box", () => {
    expect(firstMissingRequired(fields, { title: "CO", description: "  " }).label).toBe("Description");
    expect(firstMissingRequired(fields, { title: "", description: "" }).label).toBe("Title");
  });
  test("nothing missing when filled; optional and tick boxes ignored", () => {
    expect(firstMissingRequired(fields, { title: "CO", description: "Extra work", flag: false })).toBeNull();
  });
});
