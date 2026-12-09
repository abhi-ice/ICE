// 12/09/2026 regression fix: list pages asked for the full task list 8 to 13
// times per load because every chip row started its own request before the
// first answer was cached. Callers asking at the same moment now share one.
import api from "./api";
import { loadProjectTasks, _resetTaskCacheForTests } from "./drActivityChips";

jest.mock("./api", () => ({ __esModule: true, default: { get: jest.fn() } }));

beforeEach(() => {
  _resetTaskCacheForTests();
  api.get.mockReset();
});

test("callers asking at the same moment share one request", async () => {
  let release;
  api.get.mockReturnValue(new Promise((r) => { release = r; }));
  const calls = Array.from({ length: 12 }, () => loadProjectTasks("p1"));
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(api.get).toHaveBeenCalledWith("/projects/p1/tasks", { params: { include_unplanned: true } });
  release({ data: [{ id: "t1" }] });
  const lists = await Promise.all(calls);
  lists.forEach((l) => expect(l).toEqual([{ id: "t1" }]));
  // Answered from the cache afterwards.
  await loadProjectTasks("p1");
  expect(api.get).toHaveBeenCalledTimes(1);
});

test("different projects get their own request", async () => {
  api.get.mockResolvedValue({ data: [] });
  await Promise.all([loadProjectTasks("p1"), loadProjectTasks("p2"), loadProjectTasks("p1")]);
  expect(api.get).toHaveBeenCalledTimes(2);
});

test("a failed request is asked again by the next caller", async () => {
  api.get.mockRejectedValueOnce(new Error("offline"));
  const a = loadProjectTasks("p1");
  const b = loadProjectTasks("p1");
  await expect(a).rejects.toThrow("offline");
  await expect(b).rejects.toThrow("offline");
  expect(api.get).toHaveBeenCalledTimes(1);
  api.get.mockResolvedValueOnce({ data: [{ id: "t2" }] });
  await expect(loadProjectTasks("p1")).resolves.toEqual([{ id: "t2" }]);
  expect(api.get).toHaveBeenCalledTimes(2);
});
