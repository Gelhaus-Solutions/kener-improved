import { beforeEach, describe, expect, it, vi } from "vitest";

// The settings page lists this org's roles, so the default role it is given has
// to be one of them.

let stored: Record<string, unknown> | undefined;

vi.mock("$lib/server/controllers/controller.js", () => ({
  GetSiteDataByKey: vi.fn(async () => stored),
}));
vi.mock("$lib/server/db/db", () => ({
  default: {
    getRoleById: vi.fn(async (id: string) => (["o3_member", "o3_support"].includes(id) ? { id } : undefined)),
  },
}));

const action = (await import("./getOidcSettingsMasked.js")).default;
const { runWithOrg } = await import("$lib/server/db/orgContext");

const read = () => runWithOrg(3, () => (action.handler as (data: object) => Promise<Record<string, unknown>>)({}));

describe("getOidcSettingsMasked default role", () => {
  beforeEach(() => {
    stored = undefined;
  });

  it("is this org's member role before anything is saved", async () => {
    expect(await read()).toEqual({ default_role_id: "o3_member" });
  });

  it("is this org's member role where another org's is stored", async () => {
    stored = { enabled: true, default_role_id: "member" };
    expect(await read()).toEqual({ enabled: true, default_role_id: "o3_member" });
  });

  it("is the stored role where it is this org's", async () => {
    stored = { enabled: true, default_role_id: "o3_support" };
    expect(await read()).toEqual({ enabled: true, default_role_id: "o3_support" });
  });
});
