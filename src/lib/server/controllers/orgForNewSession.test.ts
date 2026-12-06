import { describe, it, expect, vi, beforeEach } from "vitest";

const members = new Map<number, number[]>();

vi.mock("../db/db.js", () => ({
  default: {
    isOrgMember: vi.fn(async (orgId: number, userId: number) => (members.get(userId) ?? []).includes(orgId)),
    getOrgsForUser: vi.fn(async (userId: number) => (members.get(userId) ?? []).map((id) => ({ id }))),
  },
}));

const { OrgForNewSession } = await import("./sessionController.js");
const { runWithOrg, DEFAULT_ORG_ID } = await import("../db/orgContext.js");

describe("OrgForNewSession", () => {
  beforeEach(() => {
    members.clear();
    members.set(7, [1, 2]);
    members.set(8, [2]);
  });

  it("starts in the org the sign-in arrived at when the user belongs to it", async () => {
    expect(await runWithOrg(2, () => OrgForNewSession(7))).toBe(2);
  });

  it("falls back to the first membership where the user does not belong to the request's org", async () => {
    members.set(9, [2]);
    expect(await runWithOrg(3, () => OrgForNewSession(9))).toBe(2);
  });

  it("uses the first membership with no request org", async () => {
    expect(await OrgForNewSession(7)).toBe(1);
  });

  it("falls back to the default org for a user with no membership", async () => {
    expect(await runWithOrg(2, () => OrgForNewSession(10))).toBe(DEFAULT_ORG_ID);
  });
});
