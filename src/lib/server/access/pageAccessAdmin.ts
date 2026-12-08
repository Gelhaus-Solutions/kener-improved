import db from "../db/db.js";
import { HashPassword } from "../controllers/commonController.js";
import { ValidateEmail } from "../tool.js";
import { InvalidAllowlistEntries, IsPageVisibility, PageVisibilityOf, type PageVisibility } from "./pageAccess.js";
import { NormaliseViewerEmail } from "./viewerAuth.js";
import type { PageViewerRecord } from "../types/db.js";

/**
 * KENER-63. Setting who may open a page, and managing its viewers, from the
 * dashboard. Every change that takes access away ends what it took away on the
 * next request: a changed or removed password bumps the page's access epoch, a
 * disabled viewer or a removed page bumps the viewer's session epoch.
 */

export const MIN_PAGE_PASSWORD_LENGTH = 8;

export interface SetPageAccessInput {
  id: number;
  visibility: string;
  /** A new password; omitted or empty keeps the current one. */
  password?: string | null;
  /** UTC seconds, or null for no expiry. */
  password_expires_at?: number | null;
  /** Addresses and ranges, separated by commas, spaces or new lines. */
  cidrs?: string | null;
}

export interface PageAccessView {
  id: number;
  visibility: PageVisibility;
  has_password: boolean;
  password_expires_at: number | null;
  cidrs: string;
}

function view(page: {
  id: number;
  visibility?: string | null;
  has_access_password?: boolean;
  access_password_expires_at?: number | null;
  access_cidrs?: string | null;
}): PageAccessView {
  return {
    id: page.id,
    visibility: PageVisibilityOf(page.visibility),
    has_password: !!page.has_access_password,
    password_expires_at:
      page.access_password_expires_at === null || page.access_password_expires_at === undefined
        ? null
        : Number(page.access_password_expires_at),
    cidrs: page.access_cidrs ?? "",
  };
}

export async function GetPageAccess(id: number): Promise<PageAccessView> {
  const page = await db.getPageById(id);
  if (!page) throw new Error(`Page with id ${id} not found`);
  return view(page);
}

export async function SetPageAccess(input: SetPageAccessInput): Promise<PageAccessView> {
  const id = Number(input.id);
  const page = Number.isFinite(id) ? await db.getPageById(id) : undefined;
  if (!page) throw new Error(`Page with id ${input.id} not found`);
  if (!IsPageVisibility(input.visibility)) throw new Error("visibility must be PUBLIC, PASSWORD or VIEWERS");
  const visibility = input.visibility;

  const cidrs = (input.cidrs ?? "").trim();
  if (cidrs !== "") {
    const invalid = InvalidAllowlistEntries(cidrs);
    if (invalid.length > 0) throw new Error(`Not an address or range: ${invalid.join(", ")}`);
  }

  const newPassword = typeof input.password === "string" && input.password !== "" ? input.password : null;
  if (newPassword !== null && newPassword.length < MIN_PAGE_PASSWORD_LENGTH) {
    throw new Error(`The page password needs at least ${MIN_PAGE_PASSWORD_LENGTH} characters`);
  }
  if (newPassword !== null && newPassword.length > 256) throw new Error("The page password is too long");

  const expiresAt =
    input.password_expires_at === null || input.password_expires_at === undefined
      ? null
      : Math.floor(Number(input.password_expires_at));
  if (expiresAt !== null && !Number.isFinite(expiresAt)) throw new Error("password_expires_at must be UTC seconds");

  const hadPassword = !!page.has_access_password;
  const keepsPassword = visibility === "PASSWORD";
  if (keepsPassword && newPassword === null && !hadPassword) {
    throw new Error("A password page needs a password");
  }

  const wasPassword = PageVisibilityOf(page.visibility) === "PASSWORD";
  // A new password, or none any more, ends the browsers the old one unlocked.
  // An expiry needs no bump: it is checked against the page on every request.
  const bumpEpoch = newPassword !== null || (wasPassword && !keepsPassword);

  await db.updatePageAccess(page.id, {
    visibility,
    ...(newPassword !== null
      ? { access_password_hash: await HashPassword(newPassword) }
      : keepsPassword
        ? {}
        : { access_password_hash: null }),
    access_password_expires_at: keepsPassword ? expiresAt : null,
    access_cidrs: visibility === "PUBLIC" || cidrs === "" ? null : cidrs,
    bumpEpoch,
  });
  return GetPageAccess(page.id);
}

// ------------------------------------------------------------------ viewers

export interface PageViewerView {
  id: number;
  email: string;
  name: string | null;
  status: string;
  last_seen_at: number | null;
  page_ids: number[];
}

function viewerView(viewer: PageViewerRecord, pageIds: number[]): PageViewerView {
  return {
    id: viewer.id,
    email: viewer.email,
    name: viewer.name,
    status: viewer.status,
    last_seen_at: viewer.last_seen_at,
    page_ids: pageIds,
  };
}

export async function GetPageViewers(): Promise<PageViewerView[]> {
  const [viewers, grants] = await Promise.all([db.getViewers(), db.getAllViewerPageGrants()]);
  const byViewer = new Map<number, number[]>();
  for (const grant of grants) {
    const list = byViewer.get(grant.viewer_id) ?? [];
    list.push(grant.page_id);
    byViewer.set(grant.viewer_id, list);
  }
  return viewers.map((viewer) =>
    viewerView(
      viewer,
      (byViewer.get(viewer.id) ?? []).sort((a, b) => a - b),
    ),
  );
}

export interface SavePageViewerInput {
  id?: number | null;
  email: string;
  name?: string | null;
  status?: string;
  page_ids: number[];
}

export async function SavePageViewer(input: SavePageViewerInput): Promise<PageViewerView> {
  const email = NormaliseViewerEmail(String(input.email ?? ""));
  if (!ValidateEmail(email)) throw new Error("A valid email address is required");
  const status = input.status ?? "ACTIVE";
  if (status !== "ACTIVE" && status !== "DISABLED") throw new Error("status must be ACTIVE or DISABLED");
  const name = typeof input.name === "string" && input.name.trim() !== "" ? input.name.trim().slice(0, 255) : null;

  // Only this org's pages: the lookup is scoped, so another org's id is not found.
  const requested = [...new Set((input.page_ids ?? []).map(Number).filter(Number.isFinite))];
  const pages = await Promise.all(requested.map((pageId) => db.getPageById(pageId)));
  const missing = requested.filter((_, i) => !pages[i]);
  if (missing.length > 0) throw new Error(`Page not found: ${missing.join(", ")}`);

  let id: number;
  if (input.id) {
    const existing = await db.getViewerById(Number(input.id));
    if (!existing) throw new Error("Viewer not found");
    if (existing.email !== email) {
      const clash = await db.getViewerByEmail(email);
      if (clash) throw new Error("Another viewer has this email address");
    }
    id = existing.id;
    const before = new Set(await db.getViewerPageIds(id));
    const losesPage = [...before].some((pageId) => !requested.includes(pageId));
    // A new address is a new person signing in: the old sessions end.
    const ends = losesPage || status === "DISABLED" || existing.email !== email;
    await db.updateViewer(id, { name, status });
    if (existing.email !== email) await db.updateViewerEmail(id, email);
    if (ends) await db.bumpViewerEpoch(id);
  } else {
    if (await db.getViewerByEmail(email)) throw new Error("A viewer with this email address exists");
    id = await db.createViewer({ email, name });
    if (status === "DISABLED") await db.updateViewer(id, { status });
  }
  await db.setViewerPages(id, requested);

  const saved = await db.getViewerById(id);
  return viewerView(
    saved!,
    requested.sort((a, b) => a - b),
  );
}

export async function DeletePageViewer(id: number): Promise<{ deleted: boolean }> {
  const viewer = await db.getViewerById(Number(id));
  if (!viewer) throw new Error("Viewer not found");
  // Explicit rather than left to ON DELETE CASCADE, which SQLite only honours
  // with foreign keys switched on.
  await db.setViewerPages(viewer.id, []);
  await db.deleteViewerSessions(viewer.id);
  await db.deleteViewer(viewer.id);
  return { deleted: true };
}
