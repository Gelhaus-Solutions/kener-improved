import { BaseRepository } from "./base.js";

export interface ImportRefRecord {
  id: number;
  org_id: number;
  source: string;
  kind: string;
  external_id: string;
  local_id: number | null;
  local_key: string | null;
}

export interface ImportRefInsert {
  source: string;
  kind: string;
  external_id: string;
  local_id?: number | null;
  local_key?: string | null;
}

/** What an importer wrote, by the source's own id (KENER-99). */
export class ImportRefsRepository extends BaseRepository {
  async getImportRefs(source: string): Promise<ImportRefRecord[]> {
    return await this.table("import_refs").where({ source }).select("*");
  }

  /** Idempotent: a ref for the same source row keeps the first answer. */
  async insertImportRef(data: ImportRefInsert): Promise<void> {
    await this.table("import_refs")
      .insert({
        source: data.source,
        kind: data.kind,
        external_id: data.external_id,
        local_id: data.local_id ?? null,
        local_key: data.local_key ?? null,
        created_at: this.knexUnscoped.fn.now(),
      })
      .onConflict(["org_id", "source", "kind", "external_id"])
      .ignore();
  }

  async deleteImportRef(source: string, kind: string, external_id: string): Promise<number> {
    return await this.table("import_refs").where({ source, kind, external_id }).del();
  }
}
