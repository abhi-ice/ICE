import { routeArea, watchActivity } from "./accessReportText";

describe("access check wording (no server addresses)", () => {
  test("a project route becomes plain words", () => {
    expect(routeArea("/api/projects/{project_id}/coordination-events")).toBe("coordination events");
    expect(routeArea("/api/projects/{project_id}/schedule/activities/{activity_id}")).toBe("schedule activities");
    expect(routeArea("/api/daily_reports/3f2a9c1e-1111-2222-3333-444455556666")).toBe("daily reports");
    expect(routeArea("/api/projects/{project_id}")).toBe("the project");
    expect(routeArea("")).toBe("the project");
  });

  test("the line says what the person did, never the address", () => {
    const w = { write: true, method: "POST", route: "/api/projects/{project_id}/coordination-events" };
    expect(watchActivity(w)).toBe("Changed coordination events");
    expect(watchActivity({ ...w, write: false, method: "GET" })).toBe("Opened coordination events");
    expect(watchActivity(w)).not.toMatch(/\/api|POST|GET|\{/);
  });

  test("the generic edit route reads as records, not 'crud'", () => {
    expect(routeArea("/api/crud/{collection}/{item_id}")).toBe("records");
    expect(routeArea("/api/crud/{collection}")).toBe("records");
    expect(routeArea("/api/crud/rfis/3f2a9c1e-1111-2222-3333-444455556666")).toBe("rfis");
    expect(watchActivity({ write: true, route: "/api/crud/{collection}/{item_id}" })).toBe("Changed records");
    expect(watchActivity({ write: true, route: "/api/crud/{collection}/{item_id}" })).not.toMatch(/crud/i);
  });
});
