import db from "../db/db.js";
import { requireOrgId } from "../db/orgContext.js";
import { roleIdFor } from "../db/provisionOrg.js";
import { GetSiteDataByKey } from "../controllers/siteDataController.js";
import { NormaliseIssuer, SyncOidcUserRoles } from "../controllers/oidcController.js";
import { BumpUserEpoch, RevokeUserSessions } from "../controllers/sessionController.js";
import type { ScimUserRow } from "../db/repositories/scim.js";
import type { OidcSettings } from "$lib/types/site.js";
import GC from "../../global-constants.js";
import {
  SCHEMA_USER,
  ScimError,
  listResponse,
  parseFilter,
  parsePaging,
  parseValuePath,
  readBoolean,
  type PatchOperation,
} from "./protocol.js";

/**
 * KENER-166. SCIM users: the members of one organisation its identity provider manages.
 *
 * Everything here runs inside the token's org. Three rules carry the security of it:
 *
 * 1. **An account is matched only by issuer and subject.** `externalId` is the
 *    provider's subject, and a create finds an existing account only where this
 *    org's OIDC issuer and that subject already name it, which is the same proof
 *    an OIDC sign-in into this org would rely on. An email address never matches
 *    an account: a create whose address another account holds is refused.
 * 2. **Only this org's membership is the provider's to change.** A person who
 *    belongs to other orgs is deactivated and removed here only; their account
 *    is deactivated as a whole only when this org is the only one they are in.
 * 3. **The account profile follows the provider only where the provider owns
 *    the identity**, which is when the account's issuer and subject are this
 *    org's issuer and the link's externalId.
 */

const SESSION_REASON = "scim_deactivated";

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function iso(seconds: number | null | undefined): string | undefined {
  return seconds ? new Date(Number(seconds) * 1000).toISOString() : undefined;
}

function orgId(): number {
  const id = requireOrgId("scim_users");
  if (id === null) throw new Error("SCIM runs inside one organisation");
  return id;
}

/** The org's OIDC settings as stored, enabled or not: provisioning ahead of switching sign-in on is normal. */
async function orgOidcSettings(): Promise<OidcSettings | null> {
  const raw = await GetSiteDataByKey("oidcSettings");
  if (!raw) return null;
  try {
    return (typeof raw === "string" ? JSON.parse(raw) : raw) as OidcSettings;
  } catch {
    return null;
  }
}

/** The issuer accounts are linked under. Without one an account could never be signed in to, so a create is refused. */
async function orgIssuer(): Promise<string> {
  const settings = await orgOidcSettings();
  const issuer = settings?.issuer_url ? NormaliseIssuer(settings.issuer_url) : "";
  if (!issuer) {
    throw new ScimError(
      400,
      "This organisation has no OIDC provider configured; set its issuer before provisioning users",
      "invalidValue",
    );
  }
  return issuer;
}

/** The role a provisioned person starts with: the OIDC default if it is one of this org's roles, else Member. */
async function defaultRoleId(settings: OidcSettings | null): Promise<string> {
  if (settings?.default_role_id && (await db.getRoleById(settings.default_role_id))) return settings.default_role_id;
  return roleIdFor(orgId(), "member");
}

// ============ Representation ============

export function toScimUser(row: ScimUserRow, baseUrl: string): Record<string, unknown> {
  const id = String(row.user_id);
  return {
    schemas: [SCHEMA_USER],
    id,
    externalId: row.external_id,
    userName: row.user_name,
    name: { formatted: row.name },
    displayName: row.name,
    active: !!Number(row.user_active) && !!Number(row.member_active),
    emails: [{ value: row.email, type: "work", primary: true }],
    meta: {
      resourceType: "User",
      created: iso(row.created_at),
      lastModified: iso(row.updated_at),
      location: `${baseUrl}/Users/${id}`,
    },
  };
}

interface UserInput {
  userName?: string;
  externalId?: string;
  name?: string;
  email?: string;
  active?: boolean;
}

function readString(value: unknown, attribute: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ScimError(400, `${attribute} must be a string`, "invalidValue");
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Attribute names are case-insensitive (RFC 7643 2.1); every key is looked up by its lowercase form. */
function lowerKeys(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k.toLowerCase(), v]));
}

function pickEmail(emails: unknown): string | undefined {
  if (!Array.isArray(emails)) return undefined;
  const entries = emails.map(lowerKeys).filter((e) => typeof e.value === "string" && e.value.trim() !== "");
  const primary = entries.find((e) => e.primary === true || e.primary === "true" || e.primary === "True");
  const chosen = primary ?? entries.find((e) => String(e.type ?? "").toLowerCase() === "work") ?? entries[0];
  return chosen ? String(chosen.value).trim().toLowerCase() : undefined;
}

function pickName(resource: Record<string, unknown>): string | undefined {
  const display = readString(resource.displayname, "displayName");
  if (display) return display;
  const name = lowerKeys(resource.name);
  const formatted = readString(name.formatted, "name.formatted");
  if (formatted) return formatted;
  const parts = [readString(name.givenname, "name.givenName"), readString(name.familyname, "name.familyName")];
  const joined = parts.filter(Boolean).join(" ").trim();
  return joined || undefined;
}

/** What a User resource (a POST or PUT body, or the result of applying a PATCH) asks for. */
export function readUserResource(body: unknown): UserInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ScimError(400, "Body must be a User resource", "invalidSyntax");
  }
  const resource = lowerKeys(body);
  const userName = readString(resource.username, "userName");
  const email = pickEmail(resource.emails) ?? (userName && userName.includes("@") ? userName.toLowerCase() : undefined);
  return {
    userName,
    externalId: readString(resource.externalid, "externalId"),
    name: pickName(resource),
    email,
    active:
      resource.active === undefined || resource.active === null ? undefined : readBoolean(resource.active, "active"),
  };
}

// ============ Reads ============

const USER_FILTERS = ["username", "externalid", "emails.value", "emails"] as const;

export async function ListScimUsers(params: URLSearchParams, baseUrl: string): Promise<Record<string, unknown>> {
  const filter = parseFilter(params.get("filter"), USER_FILTERS);
  const { startIndex, count } = parsePaging(params);
  const where =
    filter === null
      ? null
      : filter.attribute === "username"
        ? { userNameKey: filter.value.toLowerCase() }
        : filter.attribute === "externalid"
          ? { externalId: filter.value }
          : { email: filter.value };
  const total = await db.countScimUsers(where);
  const rows = count === 0 ? [] : await db.listScimUsers(where, startIndex - 1, count);
  return listResponse(
    rows.map((r) => toScimUser(r, baseUrl)),
    total,
    startIndex,
  );
}

/** A SCIM id is the account id. Anything else is unknown, never a lookup by another attribute. */
export function parseUserId(id: string): number {
  if (!/^\d{1,10}$/.test(id)) throw new ScimError(404, "User not found");
  return Number(id);
}

async function requireScimUser(userId: number): Promise<ScimUserRow> {
  const row = await db.getScimUser(userId);
  if (!row) throw new ScimError(404, "User not found");
  return row;
}

export async function GetScimUser(id: string, baseUrl: string): Promise<Record<string, unknown>> {
  return toScimUser(await requireScimUser(parseUserId(id)), baseUrl);
}

// ============ Activity ============

/**
 * Activates or deactivates a person in this org.
 *
 * The membership always follows. The account as a whole follows only when this
 * org is the only one they belong to, and never for the instance owner, whom no
 * tenant's provider may lock out of the instance.
 */
async function setActive(userId: number, active: boolean): Promise<void> {
  const org = orgId();
  const user = await db.getUserById(userId);
  if (!user) throw new ScimError(404, "User not found");
  const onlyHere = (await db.countOtherOrgMemberships(userId, org)) === 0;
  const instanceOwner = user.is_owner === "YES";

  await db.setOrgMemberActive(org, userId, active);
  if (onlyHere && !instanceOwner && !!Number(user.is_active) !== active) {
    await db.updateUserIsActive(userId, active ? 1 : 0);
  }
  if (!active) await endSessions(userId, onlyHere && !instanceOwner);
}

/** Ends the person's sessions: all of them when their account went, else only those acting in this org. */
async function endSessions(userId: number, everywhere: boolean): Promise<void> {
  if (everywhere) {
    await RevokeUserSessions(userId, SESSION_REASON);
    await BumpUserEpoch(userId);
  } else {
    await db.revokeUserSessionsInOrg(userId, orgId(), SESSION_REASON, nowSeconds());
  }
}

/** Name and email, where the provider owns the identity. An address another account holds is kept off this one. */
async function applyProfile(
  userId: number,
  input: UserInput,
  issuer: string | null,
  externalId: string,
): Promise<{ emailKept?: boolean }> {
  const user = await db.getUserById(userId);
  if (!user || !issuer || user.oidc_issuer !== issuer || user.oidc_sub !== externalId) return {};
  const patch: { name?: string; email?: string } = {};
  if (input.name && input.name !== user.name) patch.name = input.name;
  let emailKept = false;
  if (input.email && input.email !== user.email.toLowerCase()) {
    const owner = await db.getUserByEmail(input.email);
    if (owner && owner.id !== userId) emailKept = true;
    else patch.email = input.email;
  }
  if (patch.name !== undefined || patch.email !== undefined) await db.updateUserProfile(userId, patch);
  return emailKept ? { emailKept } : {};
}

// ============ Writes ============

export interface WriteResult {
  status: number;
  body: Record<string, unknown> | null;
  userId: number;
  meta?: Record<string, unknown>;
}

export async function CreateScimUser(body: unknown, baseUrl: string): Promise<WriteResult> {
  const input = readUserResource(body);
  if (!input.userName) throw new ScimError(400, "userName is required", "invalidValue");
  if (!input.externalId) {
    throw new ScimError(
      400,
      "externalId is required: it is the subject the identity provider signs in with",
      "invalidValue",
    );
  }
  if (!input.email) throw new ScimError(400, "An email address is required", "invalidValue");
  const userName = input.userName;
  const externalId = input.externalId;
  const email = input.email;

  const settings = await orgOidcSettings();
  const issuer = await orgIssuer();
  const org = orgId();

  return await db.withTransaction(async () => {
    if (await db.getScimUserLinkByUserName(userName.toLowerCase())) {
      throw new ScimError(409, "A user with this userName exists", "uniqueness");
    }
    if (await db.getScimUserLinkByExternalId(externalId)) {
      throw new ScimError(409, "A user with this externalId exists", "uniqueness");
    }

    let userId: number;
    let adopted = false;
    const existing = await db.getUserByOidcSubject(issuer, externalId);
    if (existing) {
      // The provider's own account, by issuer and subject: one it created
      // through a sign-in here, or the same person in another org that trusts
      // the same provider. Linking it gives the provider nothing an OIDC
      // sign-in into this org would not.
      userId = existing.id;
      adopted = true;
      await db.addOrgMember(org, userId, false);
      if ((await db.getUserRoleIds(userId)).length === 0) {
        await db.updateUserRoles(userId, [await defaultRoleId(settings)]);
      }
    } else {
      const owner = await db.getUserByEmail(email);
      if (owner) {
        throw new ScimError(409, "Another account already uses this email address", "uniqueness");
      }
      const [id] = await db.insertUser({
        email,
        name: input.name ?? userName,
        password_hash: "",
        role_ids: [await defaultRoleId(settings)],
        auth_provider: GC.AUTH_PROVIDER_OIDC,
        oidc_issuer: issuer,
        oidc_sub: externalId,
      });
      userId = Number(id);
      // The provider vouches for the address, as an OIDC sign-in does.
      await db.updateIsVerified(userId, 1);
    }

    const now = nowSeconds();
    await db.insertScimUserLink({
      user_id: userId,
      user_name: userName,
      user_name_key: userName.toLowerCase(),
      external_id: externalId,
      created_at: now,
      updated_at: now,
    });
    const profile = adopted ? await applyProfile(userId, input, issuer, externalId) : {};
    await setActive(userId, input.active ?? true);

    const row = await requireScimUser(userId);
    return {
      status: 201,
      body: toScimUser(row, baseUrl),
      userId,
      meta: { adopted, userName, externalId, active: input.active ?? true, ...profile },
    };
  });
}

/**
 * Brings a managed person to the state `input` describes.
 *
 * Shared by PUT and PATCH: a PATCH is applied to the current representation
 * first, and what comes out is written exactly as a PUT body would be.
 */
async function applyUpdate(userId: number, input: UserInput, baseUrl: string): Promise<WriteResult> {
  return await db.withTransaction(async () => {
    const link = await db.getScimUserLink(userId);
    if (!link) throw new ScimError(404, "User not found");
    const before = await requireScimUser(userId);

    if (input.externalId && input.externalId !== link.external_id) {
      throw new ScimError(400, "externalId cannot change; delete the user and create it again", "mutability");
    }
    const changes: Record<string, unknown> = {};
    if (input.userName && input.userName !== link.user_name) {
      const key = input.userName.toLowerCase();
      const holder = await db.getScimUserLinkByUserName(key);
      if (holder && holder.user_id !== userId)
        throw new ScimError(409, "A user with this userName exists", "uniqueness");
      await db.updateScimUserLink(userId, { user_name: input.userName, user_name_key: key });
      changes.userName = input.userName;
    }

    const settings = await orgOidcSettings();
    const issuer = settings?.issuer_url ? NormaliseIssuer(settings.issuer_url) : null;
    const profile = await applyProfile(userId, input, issuer, link.external_id);

    const wasActive = !!Number(before.user_active) && !!Number(before.member_active);
    if (input.active !== undefined && input.active !== wasActive) {
      await setActive(userId, input.active);
      changes.active = input.active;
    }
    await db.updateScimUserLink(userId, { updated_at: nowSeconds() });

    return {
      status: 200,
      body: toScimUser(await requireScimUser(userId), baseUrl),
      userId,
      meta: { ...changes, ...profile },
    };
  });
}

export async function ReplaceScimUser(id: string, body: unknown, baseUrl: string): Promise<WriteResult> {
  const userId = parseUserId(id);
  const input = readUserResource(body);
  if (!input.userName) throw new ScimError(400, "userName is required", "invalidValue");
  // A replace that leaves `active` out means active (RFC 7643 4.1.1 has no default, and every client sends it).
  return await applyUpdate(userId, { ...input, active: input.active ?? true }, baseUrl);
}

export async function PatchScimUser(id: string, ops: PatchOperation[], baseUrl: string): Promise<WriteResult> {
  const userId = parseUserId(id);
  const current = toScimUser(await requireScimUser(userId), baseUrl);
  const patched = applyUserPatch(current, ops);
  return await applyUpdate(userId, readUserResource(patched), baseUrl);
}

/**
 * Removes a person from this org: membership, roles, groups and the link.
 *
 * Never a hard delete. The account stays, deactivated when this org was the
 * only one it belonged to, so audit rows and authored incidents keep their author.
 */
export async function DeleteScimUser(id: string): Promise<WriteResult> {
  const userId = parseUserId(id);
  const org = orgId();
  return await db.withTransaction(async () => {
    const link = await db.getScimUserLink(userId);
    if (!link) throw new ScimError(404, "User not found");
    const user = await db.getUserById(userId);
    const onlyHere = (await db.countOtherOrgMemberships(userId, org)) === 0;
    const instanceOwner = user?.is_owner === "YES";

    await db.updateUserRoles(userId, []);
    await db.removeUserFromAllScimGroups(userId);
    await db.deleteScimUserLink(userId);
    await db.removeOrgMember(org, userId);
    if (onlyHere && !instanceOwner) await db.updateUserIsActive(userId, 0);
    await endSessions(userId, onlyHere && !instanceOwner);

    return { status: 204, body: null, userId, meta: { userName: link.user_name, externalId: link.external_id } };
  });
}

// ============ PATCH ============

const USER_ATTRIBUTES: Record<string, string> = {
  username: "userName",
  externalid: "externalId",
  displayname: "displayName",
  active: "active",
  name: "name",
  emails: "emails",
};

/**
 * Applies PatchOp operations to a User representation (RFC 7644 3.5.2).
 *
 * Covers what Entra ID, Okta and authentik send: a path-less add or replace
 * with an object of attributes, `active`, `userName`, `externalId`,
 * `displayName`, `name.*`, `emails`, and `emails[type eq "work"].value`.
 * Attributes Kener does not keep are accepted and have no effect.
 */
export function applyUserPatch(resource: Record<string, unknown>, ops: PatchOperation[]): Record<string, unknown> {
  const next: Record<string, unknown> = structuredClone(resource);
  for (const op of ops) {
    if (op.path === null) {
      for (const [key, value] of Object.entries(op.value as Record<string, unknown>)) {
        setPath(next, key, value, op.op);
      }
      continue;
    }
    if (op.op === "remove") removePath(next, op.path);
    else setPath(next, op.path, op.value, op.op);
  }
  return next;
}

function canonical(attribute: string): string | null {
  return USER_ATTRIBUTES[attribute.toLowerCase()] ?? null;
}

function stripUrn(path: string): string {
  return path.replace(/^urn:ietf:params:scim:schemas:core:2\.0:User:/i, "");
}

function setPath(target: Record<string, unknown>, rawPath: string, value: unknown, op: "add" | "replace" | "remove") {
  const path = stripUrn(rawPath);
  const valuePath = parseValuePath(path);
  if (valuePath) {
    if (valuePath.attribute !== "emails") return;
    const emails = Array.isArray(target.emails) ? (target.emails as Record<string, unknown>[]) : [];
    const index = emails.findIndex((e) => matches(e, valuePath.filter.attribute, valuePath.filter.value));
    const entry = index >= 0 ? { ...emails[index] } : { [valuePath.filter.attribute]: coerce(valuePath.filter.value) };
    if (valuePath.sub) entry[valuePath.sub] = value;
    else if (value && typeof value === "object") Object.assign(entry, value);
    if (index >= 0) emails[index] = entry;
    else emails.unshift(entry);
    target.emails = emails;
    return;
  }

  const [head, ...rest] = path.split(".");
  const attribute = canonical(head);
  if (!attribute) return;
  if (rest.length > 0) {
    if (attribute === "name") {
      const name = { ...lowerKeys(target.name) } as Record<string, unknown>;
      name[rest.join(".").toLowerCase()] = value;
      target.name = { formatted: name.formatted, givenName: name.givenname, familyName: name.familyname };
      // A changed part replaces the stored full name, which was derived from the parts.
      if (rest[0].toLowerCase() !== "formatted") delete (target.name as Record<string, unknown>).formatted;
      delete target.displayName;
    } else if (attribute === "emails" && rest[0].toLowerCase() === "value") {
      target.emails = [{ value, type: "work", primary: true }];
    }
    return;
  }

  if (attribute === "emails" && op === "add" && Array.isArray(value)) {
    // Add to a multi-valued attribute: a primary among the new values wins.
    const current = Array.isArray(target.emails) ? (target.emails as unknown[]) : [];
    target.emails = [...value, ...current];
  } else if (attribute === "name" && value && typeof value === "object") {
    target.name = { ...lowerKeysToCanonical(target.name), ...(value as Record<string, unknown>) };
    delete target.displayName;
  } else {
    target[attribute] = value;
  }
}

function removePath(target: Record<string, unknown>, rawPath: string) {
  const path = stripUrn(rawPath);
  const valuePath = parseValuePath(path);
  if (valuePath) {
    if (valuePath.attribute === "emails" && Array.isArray(target.emails)) {
      target.emails = (target.emails as Record<string, unknown>[]).filter(
        (e) => !matches(e, valuePath.filter.attribute, valuePath.filter.value),
      );
    }
    return;
  }
  const attribute = canonical(path.split(".")[0]);
  // The identifiers cannot be removed; everything else Kener stores is required.
  if (attribute === "userName" || attribute === "externalId") {
    throw new ScimError(400, `${attribute} cannot be removed`, "mutability");
  }
}

function matches(entry: Record<string, unknown>, attribute: string, value: string): boolean {
  const field = lowerKeys(entry)[attribute];
  return String(field ?? "").toLowerCase() === value.toLowerCase();
}

function coerce(value: string): unknown {
  return value === "true" ? true : value === "false" ? false : value;
}

function lowerKeysToCanonical(name: unknown): Record<string, unknown> {
  const lower = lowerKeys(name);
  return { formatted: lower.formatted, givenName: lower.givenname, familyName: lower.familyname };
}

// ============ Groups → roles ============

/**
 * Recomputes a person's roles in this org from their SCIM groups, through the
 * org's OIDC group mappings, exactly as an OIDC sign-in does from its groups
 * claim. Roles given by hand are kept. Sessions are invalidated when it changed.
 */
export async function SyncScimRoles(userId: number): Promise<boolean> {
  const settings = await orgOidcSettings();
  const before = (await db.getUserRoleIds(userId)).sort().join(",");
  const groups = await db.getScimGroupNamesForUser(userId);
  await SyncOidcUserRoles(userId, groups, {
    ...(settings ?? ({} as OidcSettings)),
    default_role_id: await defaultRoleId(settings),
  });
  const after = (await db.getUserRoleIds(userId)).sort().join(",");
  if (before === after) return false;
  await BumpUserEpoch(userId);
  return true;
}
