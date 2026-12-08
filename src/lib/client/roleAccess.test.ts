import { describe, expect, it } from "vitest";
import { saveRoleAccess, type PageLimit } from "./roleAccess";

const ALL: PageLimit = { restricted: false, page_ids: [] };
const only = (...page_ids: number[]): PageLimit => ({ restricted: true, page_ids });

async function save(saved: PageLimit, wanted: PageLimit, failOn?: string) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  let stored = saved;
  const result = saveRoleAccess(
    async (action, data) => {
      calls.push([action, data]);
      if (action === failOn) throw new Error("refused");
    },
    { roleId: "team", permissionIds: ["pages.write"], saved, wanted, limitSaved: (limit) => (stored = limit) },
  );
  const error = await result.then(
    () => null,
    (e: Error) => e.message,
  );
  return { calls, actions: calls.map(([action]) => action), error, stored };
}

describe("saveRoleAccess", () => {
  it("puts a limit on before the grants", async () => {
    const { calls } = await save(ALL, only(1, 2));
    expect(calls).toEqual([
      ["setRolePageScope", { role_id: "team", page_ids: [1, 2] }],
      ["updateRolePermissions", { roleId: "team", permissionIds: ["pages.write"] }],
    ]);
  });

  it("takes a limit off after the grants", async () => {
    const { calls, actions } = await save(only(1), ALL);
    expect(actions).toEqual(["updateRolePermissions", "setRolePageScope"]);
    expect(calls[1][1]).toEqual({ role_id: "team", page_ids: [] });
  });

  it("keeps the limit when the grants fail while lifting it", async () => {
    const { actions, error } = await save(only(1), ALL, "updateRolePermissions");
    expect(actions).toEqual(["updateRolePermissions"]);
    expect(error).toBe("refused");
  });

  it("grants nothing when the new limit is refused", async () => {
    const { actions } = await save(ALL, only(1), "setRolePageScope");
    expect(actions).toEqual(["setRolePageScope"]);
  });

  it("lifts a limit that went in before the grants failed, when asked to on the retry", async () => {
    const first = await save(ALL, only(1), "updateRolePermissions");
    expect(first.stored).toEqual(only(1));

    const retry = await save(first.stored, ALL);
    expect(retry.actions).toEqual(["updateRolePermissions", "setRolePageScope"]);
  });

  it("leaves an unchanged limit alone", async () => {
    expect((await save(ALL, ALL)).actions).toEqual(["updateRolePermissions"]);
    expect((await save(only(1, 2), only(2, 1))).actions).toEqual(["updateRolePermissions"]);
  });

  it("never sends an empty limit, which the server reads as none", async () => {
    const { actions, error } = await save(only(1), only());
    expect(actions).toEqual([]);
    expect(error).toBe("Pick at least one page.");
  });
});
