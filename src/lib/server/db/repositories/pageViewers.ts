import { BaseRepository } from "./base.js";
import type { PageViewerRecord, ViewerSessionRecord } from "../../types/db.js";

// KENER-63. The people who may read private status pages, the pages each may
// read, and their sessions. All three tables are tenant tables, so every query
// here is scoped to the org the request arrived at: a viewer of one org is
// simply not found at another org's hostname.
//
// Like `sessions`, there is no bare session getter: a live session is one that
// is unrevoked, unexpired and belongs to an active viewer, and that is decided
// in the WHERE clause.

function num(value: unknown): number {
  return Number(value ?? 0);
}

function numOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function mapViewer(row: Record<string, unknown>): PageViewerRecord {
  return {
    id: num(row.id),
    org_id: num(row.org_id),
    email: String(row.email),
    name: (row.name as string | null) ?? null,
    status: String(row.status),
    session_epoch: num(row.session_epoch),
    login_code_hash: (row.login_code_hash as string | null) ?? null,
    login_code_expires_at: numOrNull(row.login_code_expires_at),
    login_code_attempts: num(row.login_code_attempts),
    last_seen_at: numOrNull(row.last_seen_at),
    created_at: row.created_at as PageViewerRecord["created_at"],
  };
}

export class PageViewersRepository extends BaseRepository {
  async getViewers(): Promise<PageViewerRecord[]> {
    const rows = (await this.table("page_viewers").select("*").orderBy("email", "asc")) as Record<string, unknown>[];
    return rows.map(mapViewer);
  }

  async getViewerById(id: number): Promise<PageViewerRecord | undefined> {
    const row = (await this.table("page_viewers").where("id", id).first()) as Record<string, unknown> | undefined;
    return row ? mapViewer(row) : undefined;
  }

  /** `email` is compared as given: callers normalise it to lower case first. */
  async getViewerByEmail(email: string): Promise<PageViewerRecord | undefined> {
    const row = (await this.table("page_viewers").where("email", email).first()) as Record<string, unknown> | undefined;
    return row ? mapViewer(row) : undefined;
  }

  async createViewer(data: { email: string; name: string | null }): Promise<number> {
    const rows = await this.table("page_viewers")
      .insert({
        email: data.email,
        name: data.name,
        status: "ACTIVE",
        session_epoch: 0,
        login_code_attempts: 0,
        created_at: this.knexUnscoped.fn.now(),
        updated_at: this.knexUnscoped.fn.now(),
      })
      .returning("id");
    const first = (rows as unknown[])[0];
    return typeof first === "object" && first !== null ? num((first as { id: unknown }).id) : num(first);
  }

  async updateViewer(id: number, data: { name?: string | null; status?: string }): Promise<number> {
    return await this.table("page_viewers")
      .where("id", id)
      .update({ ...data, updated_at: this.knexUnscoped.fn.now() })
      .then((n) => Number(n));
  }

  async deleteViewer(id: number): Promise<number> {
    return await this.table("page_viewers")
      .where("id", id)
      .del()
      .then((n) => Number(n));
  }

  async updateViewerEmail(id: number, email: string): Promise<void> {
    await this.table("page_viewers").where("id", id).update({ email, updated_at: this.knexUnscoped.fn.now() });
  }

  async deleteViewerSessions(viewerId: number): Promise<void> {
    await this.table("viewer_sessions").where("viewer_id", viewerId).del();
  }

  /** Ends every session the viewer holds. */
  async bumpViewerEpoch(id: number): Promise<void> {
    await this.table("page_viewers").where("id", id).increment("session_epoch", 1);
  }

  async setViewerLoginCode(id: number, hash: string | null, expiresAt: number | null): Promise<void> {
    await this.table("page_viewers").where("id", id).update({
      login_code_hash: hash,
      login_code_expires_at: expiresAt,
      login_code_attempts: 0,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  /**
   * Spends one try on the viewer's code, in one statement, and says whether a
   * try was left. Parallel tries each claim their own, so `max` holds.
   */
  async claimViewerLoginAttempt(id: number, max: number): Promise<boolean> {
    const changed = await this.table("page_viewers")
      .where("id", id)
      .andWhere("login_code_attempts", "<", max)
      .increment("login_code_attempts", 1);
    return Number(changed) === 1;
  }

  /** Voids the code if it is still this one. Only one of two parallel sign-ins with it gets true. */
  async spendViewerLoginCode(id: number, hash: string): Promise<boolean> {
    const changed = await this.table("page_viewers").where("id", id).andWhere("login_code_hash", hash).update({
      login_code_hash: null,
      login_code_expires_at: null,
      login_code_attempts: 0,
      updated_at: this.knexUnscoped.fn.now(),
    });
    return Number(changed) === 1;
  }

  // ------------------------------------------------------------ page grants

  async getViewerPageIds(viewerId: number): Promise<number[]> {
    const rows = (await this.table("page_viewer_pages").select("page_id").where("viewer_id", viewerId)) as {
      page_id: unknown;
    }[];
    return rows.map((r) => num(r.page_id));
  }

  async getAllViewerPageGrants(): Promise<{ viewer_id: number; page_id: number }[]> {
    const rows = (await this.table("page_viewer_pages").select("viewer_id", "page_id")) as Record<string, unknown>[];
    return rows.map((r) => ({ viewer_id: num(r.viewer_id), page_id: num(r.page_id) }));
  }

  /** Replaces the viewer's grants with exactly these pages. */
  async setViewerPages(viewerId: number, pageIds: number[]): Promise<void> {
    await this.table("page_viewer_pages").where("viewer_id", viewerId).del();
    if (pageIds.length === 0) return;
    await this.table("page_viewer_pages").insert(
      pageIds.map((page_id) => ({ viewer_id: viewerId, page_id, created_at: this.knexUnscoped.fn.now() })),
    );
  }

  // --------------------------------------------------------------- sessions

  async createViewerSession(row: Omit<ViewerSessionRecord, "org_id" | "revoked_at">): Promise<void> {
    await this.table("viewer_sessions").insert({ ...row, revoked_at: null, created_at: this.knexUnscoped.fn.now() });
  }

  /**
   * A session usable right now, with its viewer, or undefined. The viewer's
   * status and epoch are part of the answer, not left to the caller.
   */
  async getLiveViewerSession(
    id: string,
    now: number,
  ): Promise<{ session: ViewerSessionRecord; viewer: PageViewerRecord } | undefined> {
    const row = (await this.table("viewer_sessions as s")
      .join("page_viewers as v", "v.id", "s.viewer_id")
      .select(
        "s.id as s_id",
        "s.org_id as s_org_id",
        "s.viewer_id as s_viewer_id",
        "s.issued_at as s_issued_at",
        "s.last_seen_at as s_last_seen_at",
        "s.expires_at as s_expires_at",
        "s.revoked_at as s_revoked_at",
        "s.epoch as s_epoch",
        "s.ip as s_ip",
        "s.user_agent as s_user_agent",
        "v.*",
      )
      .where("s.id", id)
      .whereNull("s.revoked_at")
      .andWhere("s.expires_at", ">", now)
      .andWhere("v.status", "ACTIVE")
      .andWhereRaw("s.epoch = v.session_epoch")
      .first()) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      session: {
        id: String(row.s_id),
        org_id: num(row.s_org_id),
        viewer_id: num(row.s_viewer_id),
        issued_at: num(row.s_issued_at),
        last_seen_at: num(row.s_last_seen_at),
        expires_at: num(row.s_expires_at),
        revoked_at: numOrNull(row.s_revoked_at),
        epoch: num(row.s_epoch),
        ip: (row.s_ip as string | null) ?? null,
        user_agent: (row.s_user_agent as string | null) ?? null,
      },
      viewer: mapViewer(row),
    };
  }

  async revokeViewerSession(id: string, now: number): Promise<void> {
    await this.table("viewer_sessions").where("id", id).whereNull("revoked_at").update({ revoked_at: now });
  }

  /** Throttled like `touchSession`: a write only when the stored value is stale. */
  async touchViewerSession(id: string, viewerId: number, now: number, staleBefore: number): Promise<void> {
    const touched = await this.table("viewer_sessions")
      .where("id", id)
      .andWhere("last_seen_at", "<", staleBefore)
      .update({ last_seen_at: now })
      .then((n) => Number(n));
    if (touched > 0) await this.table("page_viewers").where("id", viewerId).update({ last_seen_at: now });
  }

  async pruneViewerSessions(before: number): Promise<number> {
    return await this.table("viewer_sessions")
      .where("expires_at", "<", before)
      .del()
      .then((n) => Number(n));
  }
}
