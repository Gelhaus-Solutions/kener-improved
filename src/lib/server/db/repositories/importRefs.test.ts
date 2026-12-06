import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Knex from "knex";
import type { Knex as KnexType } from "knex";
import { ImportRefsRepository } from "./importRefs.js";
import { runWithOrg } from "../orgContext.js";
import { up } from "../../../../../migrations/20261206130000_add_import_refs.js";

describe("ImportRefsRepository", () => {
  let db: KnexType;
  let repo: ImportRefsRepository;

  beforeEach(async () => {
    db = Knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
    await up(db);
    repo = new ImportRefsRepository(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("remembers a source row once, whatever the second answer", async () => {
    await runWithOrg(1, async () => {
      await repo.insertImportRef({ source: "statuspage", kind: "incident", external_id: "i1", local_id: 5 });
      await repo.insertImportRef({ source: "statuspage", kind: "incident", external_id: "i1", local_id: 9 });
      const refs = await repo.getImportRefs("statuspage");
      expect(refs).toHaveLength(1);
      expect(refs[0]).toMatchObject({ kind: "incident", external_id: "i1", local_id: 5, local_key: null });
    });
  });

  it("keeps one org's refs out of another's, and one source's out of another's", async () => {
    await runWithOrg(1, () =>
      repo.insertImportRef({ source: "statuspage", kind: "component", external_id: "c1", local_key: "api" }),
    );
    await runWithOrg(2, () =>
      repo.insertImportRef({ source: "statuspage", kind: "component", external_id: "c1", local_key: "other_api" }),
    );
    await runWithOrg(1, () =>
      repo.insertImportRef({ source: "other", kind: "component", external_id: "c1", local_key: "x" }),
    );

    expect((await runWithOrg(1, () => repo.getImportRefs("statuspage"))).map((r) => r.local_key)).toEqual(["api"]);
    expect((await runWithOrg(2, () => repo.getImportRefs("statuspage"))).map((r) => r.local_key)).toEqual([
      "other_api",
    ]);
  });

  it("forgets one ref and only that one", async () => {
    await runWithOrg(1, async () => {
      await repo.insertImportRef({ source: "statuspage", kind: "component", external_id: "c1", local_key: "a" });
      await repo.insertImportRef({ source: "statuspage", kind: "component", external_id: "c2", local_key: "b" });
      expect(await repo.deleteImportRef("statuspage", "component", "c1")).toBe(1);
      expect((await repo.getImportRefs("statuspage")).map((r) => r.external_id)).toEqual(["c2"]);
    });
  });
});
