import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMock = {
  getMonitorByTag: vi.fn(),
  getMonitors: vi.fn(),
  getPageById: vi.fn(),
};
vi.mock("$lib/server/db/db", () => ({ default: dbMock }));

const { parseManagedChange, AssertMonitorNotManaged, AssertPageNotManaged, AssertCategoryNotManaged } =
  await import("./managed.js");

const hash = "a".repeat(64);

beforeEach(() => {
  for (const fn of Object.values(dbMock)) fn.mockReset();
});

describe("parseManagedChange", () => {
  it("says nothing when the body says nothing", () => {
    expect(parseManagedChange({})).toEqual({ change: undefined });
  });
  it("takes a resource with its hash, and releases it with null", () => {
    expect(parseManagedChange({ managed_by: "config", config_hash: hash })).toEqual({
      change: { managed_by: "config", config_hash: hash },
    });
    expect(parseManagedChange({ managed_by: null })).toEqual({ change: { managed_by: null, config_hash: null } });
  });
  it("refuses another owner, a missing or malformed hash, and a hash alone", () => {
    expect(parseManagedChange({ managed_by: "terraform", config_hash: hash })).toHaveProperty("error");
    expect(parseManagedChange({ managed_by: "config" })).toHaveProperty("error");
    expect(parseManagedChange({ managed_by: "config", config_hash: "xyz" })).toHaveProperty("error");
    expect(parseManagedChange({ config_hash: hash })).toEqual({ error: "config_hash needs managed_by" });
  });
});

describe("the dashboard's refusals", () => {
  it("refuses a change to a monitor a file declares, with 409 and where to change it", async () => {
    dbMock.getMonitorByTag.mockResolvedValue({ tag: "web", managed_by: "config" });
    await expect(AssertMonitorNotManaged("web")).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("defined in a configuration file"),
    });
  });
  it("finds the monitor by id when the payload has no tag", async () => {
    dbMock.getMonitors.mockResolvedValue([{ tag: "web", managed_by: "config" }]);
    await expect(AssertMonitorNotManaged(undefined, 7)).rejects.toMatchObject({ status: 409 });
  });
  it("lets the dashboard change its own monitors and create new ones", async () => {
    dbMock.getMonitorByTag.mockResolvedValueOnce({ tag: "mine", managed_by: null }).mockResolvedValueOnce(undefined);
    await expect(AssertMonitorNotManaged("mine")).resolves.toBeUndefined();
    await expect(AssertMonitorNotManaged("fresh")).resolves.toBeUndefined();
  });
  it("refuses a page a file declares, and names the home page", async () => {
    dbMock.getPageById.mockResolvedValue({ page_path: "", managed_by: "config" });
    await expect(AssertPageNotManaged(1)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("'home'"),
    });
    dbMock.getPageById.mockResolvedValue({ page_path: "x", managed_by: null });
    await expect(AssertPageNotManaged(2)).resolves.toBeUndefined();
  });
  it("refuses renaming a category that holds a declared monitor", async () => {
    dbMock.getMonitors.mockResolvedValue([
      { tag: "a", managed_by: null },
      { tag: "b", managed_by: "config" },
    ]);
    await expect(AssertCategoryNotManaged("Infra")).rejects.toMatchObject({ status: 409 });
    expect(dbMock.getMonitors).toHaveBeenCalledWith({ category_name: "Infra" });
    await expect(AssertCategoryNotManaged("")).resolves.toBeUndefined();
  });
});
