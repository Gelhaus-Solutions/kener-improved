import db from "../db/db.js";
import type { ScimGroupRecord } from "../db/repositories/scim.js";
import { SyncScimRoles } from "./users.js";
import {
  SCHEMA_GROUP,
  ScimError,
  listResponse,
  parseFilter,
  parsePaging,
  parseValuePath,
  type PatchOperation,
} from "./protocol.js";

/**
 * KENER-166. SCIM groups.
 *
 * A group is a name and a member list. It grants nothing by itself: its display
 * name is looked up in the org's OIDC group mappings, the same table an OIDC
 * sign-in reads its groups claim through, so one mapping serves both. Members
 * are only people this org's provider manages; any other id is ignored.
 */

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function iso(seconds: number): string {
  return new Date(Number(seconds) * 1000).toISOString();
}

export interface GroupWriteResult {
  status: number;
  body: Record<string, unknown> | null;
  groupId: number;
  meta?: Record<string, unknown>;
}

function toScimGroup(group: ScimGroupRecord, memberIds: number[], baseUrl: string): Record<string, unknown> {
  const id = String(group.id);
  return {
    schemas: [SCHEMA_GROUP],
    id,
    ...(group.external_id ? { externalId: group.external_id } : {}),
    displayName: group.display_name,
    members: memberIds.map((m) => ({ value: String(m), $ref: `${baseUrl}/Users/${m}` })),
    meta: {
      resourceType: "Group",
      created: iso(group.created_at),
      lastModified: iso(group.updated_at),
      location: `${baseUrl}/Groups/${id}`,
    },
  };
}

function parseGroupId(id: string): number {
  if (!/^\d{1,10}$/.test(id)) throw new ScimError(404, "Group not found");
  return Number(id);
}

async function requireGroup(groupId: number): Promise<ScimGroupRecord> {
  const group = await db.getScimGroup(groupId);
  if (!group) throw new ScimError(404, "Group not found");
  return group;
}

async function memberIdsOf(groupId: number): Promise<number[]> {
  return (await db.getScimGroupMemberIds([groupId])).map((m) => m.user_id).sort((a, b) => a - b);
}

/** Member ids from a `members` value, kept only where they are people this org's provider manages. */
async function managedMemberIds(value: unknown): Promise<number[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ScimError(400, "members must be an array", "invalidValue");
  const ids = new Set<number>();
  for (const entry of value) {
    const raw = entry && typeof entry === "object" ? (entry as Record<string, unknown>).value : undefined;
    if (typeof raw !== "string" && typeof raw !== "number") {
      throw new ScimError(400, "Each member needs a value", "invalidValue");
    }
    const text = String(raw);
    if (!/^\d{1,10}$/.test(text)) continue;
    if (await db.getScimUserLink(Number(text))) ids.add(Number(text));
  }
  return [...ids];
}

function readDisplayName(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ScimError(400, "displayName is required", "invalidValue");
  }
  return value.trim();
}

function readExternalId(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new ScimError(400, "externalId must be a string", "invalidValue");
  return value;
}

function lowerKeys(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k.toLowerCase(), v]));
}

async function assertNameFree(displayName: string, groupId: number | null): Promise<void> {
  const holder = await db.getScimGroupByName(displayName);
  if (holder && holder.id !== groupId) throw new ScimError(409, "A group with this displayName exists", "uniqueness");
}

async function syncRoles(userIds: Iterable<number>): Promise<number[]> {
  const changed: number[] = [];
  for (const userId of new Set(userIds)) {
    if (await SyncScimRoles(userId)) changed.push(userId);
  }
  return changed;
}

// ============ Reads ============

export async function ListScimGroups(params: URLSearchParams, baseUrl: string): Promise<Record<string, unknown>> {
  const filter = parseFilter(params.get("filter"), ["displayname"]);
  const { startIndex, count } = parsePaging(params);
  const name = filter?.value ?? null;
  const total = await db.countScimGroups(name);
  const groups = count === 0 ? [] : await db.listScimGroups(name, startIndex - 1, count);
  // `excludedAttributes=members` is how clients ask for a light listing.
  const withMembers = !/\bmembers\b/i.test(params.get("excludedAttributes") ?? "");
  const memberRows = withMembers ? await db.getScimGroupMemberIds(groups.map((g) => g.id)) : [];
  return listResponse(
    groups.map((g) => {
      const resource = toScimGroup(
        g,
        memberRows.filter((m) => m.group_id === g.id).map((m) => m.user_id),
        baseUrl,
      );
      if (!withMembers) delete resource.members;
      return resource;
    }),
    total,
    startIndex,
  );
}

export async function GetScimGroup(id: string, baseUrl: string): Promise<Record<string, unknown>> {
  const group = await requireGroup(parseGroupId(id));
  return toScimGroup(group, await memberIdsOf(group.id), baseUrl);
}

// ============ Writes ============

export async function CreateScimGroup(body: unknown, baseUrl: string): Promise<GroupWriteResult> {
  const resource = lowerKeys(body);
  const displayName = readDisplayName(resource.displayname);
  const externalId = readExternalId(resource.externalid);
  return await db.withTransaction(async () => {
    await assertNameFree(displayName, null);
    const members = await managedMemberIds(resource.members);
    const now = nowSeconds();
    const groupId = await db.insertScimGroup({
      display_name: displayName,
      external_id: externalId,
      created_at: now,
      updated_at: now,
    });
    await db.addScimGroupMembers(groupId, members);
    const rolesChanged = await syncRoles(members);
    return {
      status: 201,
      body: toScimGroup(await requireGroup(groupId), await memberIdsOf(groupId), baseUrl),
      groupId,
      meta: { displayName, members, rolesChanged },
    };
  });
}

export async function ReplaceScimGroup(id: string, body: unknown, baseUrl: string): Promise<GroupWriteResult> {
  const groupId = parseGroupId(id);
  const resource = lowerKeys(body);
  const displayName = readDisplayName(resource.displayname);
  const externalId = readExternalId(resource.externalid);
  return await db.withTransaction(async () => {
    const group = await requireGroup(groupId);
    await assertNameFree(displayName, groupId);
    const before = await memberIdsOf(groupId);
    const after = await managedMemberIds(resource.members);
    await db.updateScimGroup(groupId, { display_name: displayName, external_id: externalId, updated_at: nowSeconds() });
    await db.removeScimGroupMembers(
      groupId,
      before.filter((m) => !after.includes(m)),
    );
    await db.addScimGroupMembers(groupId, after);
    // A rename changes what the mapping grants every member, so all of them are recomputed.
    const affected = group.display_name === displayName ? symmetricDifference(before, after) : [...before, ...after];
    const rolesChanged = await syncRoles(affected);
    return {
      status: 200,
      body: toScimGroup(await requireGroup(groupId), await memberIdsOf(groupId), baseUrl),
      groupId,
      meta: { displayName, members: after, rolesChanged },
    };
  });
}

/**
 * PATCH, as authentik sends it: `add` to `members`, `remove` of
 * `members[value eq "<id>"]`, and a path-less `replace` carrying `displayName`
 * and `externalId`. Entra's `replace` of `members` and `displayName` by path
 * are covered too.
 */
export async function PatchScimGroup(id: string, ops: PatchOperation[], baseUrl: string): Promise<GroupWriteResult> {
  const groupId = parseGroupId(id);
  return await db.withTransaction(async () => {
    const group = await requireGroup(groupId);
    const before = await memberIdsOf(groupId);
    const members = new Set(before);
    let displayName = group.display_name;
    let externalId = group.external_id;

    const applyAttribute = async (attribute: string, op: PatchOperation["op"], value: unknown) => {
      if (attribute === "displayname") displayName = readDisplayName(value);
      else if (attribute === "externalid") externalId = readExternalId(value);
      else if (attribute === "members") {
        const ids = await managedMemberIds(value);
        if (op === "replace") members.clear();
        for (const m of ids) members.add(m);
      }
    };

    for (const op of ops) {
      if (op.path === null) {
        for (const [key, value] of Object.entries(op.value as Record<string, unknown>)) {
          await applyAttribute(key.toLowerCase(), op.op, value);
        }
        continue;
      }
      const path = op.path.replace(/^urn:ietf:params:scim:schemas:core:2\.0:Group:/i, "");
      const valuePath = parseValuePath(path);
      if (valuePath) {
        if (valuePath.attribute !== "members" || valuePath.filter.attribute !== "value") {
          throw new ScimError(400, `Unsupported path '${op.path}'`, "invalidPath");
        }
        if (op.op === "remove") members.delete(Number(valuePath.filter.value));
        continue;
      }
      const attribute = path.toLowerCase();
      if (op.op === "remove") {
        if (attribute === "members") {
          // Entra removes listed members with a value; without one the whole list goes.
          if (Array.isArray(op.value)) for (const m of listedMemberIds(op.value)) members.delete(m);
          else members.clear();
        } else if (attribute === "externalid") externalId = null;
        else if (attribute === "displayname") throw new ScimError(400, "displayName cannot be removed", "mutability");
        continue;
      }
      await applyAttribute(attribute, op.op, op.value);
    }

    if (displayName !== group.display_name) await assertNameFree(displayName, groupId);
    const after = [...members].sort((a, b) => a - b);
    await db.updateScimGroup(groupId, { display_name: displayName, external_id: externalId, updated_at: nowSeconds() });
    await db.removeScimGroupMembers(
      groupId,
      before.filter((m) => !members.has(m)),
    );
    await db.addScimGroupMembers(
      groupId,
      after.filter((m) => !before.includes(m)),
    );
    const affected = group.display_name === displayName ? symmetricDifference(before, after) : [...before, ...after];
    const rolesChanged = await syncRoles(affected);
    return {
      status: 200,
      body: toScimGroup(await requireGroup(groupId), await memberIdsOf(groupId), baseUrl),
      groupId,
      meta: {
        added: after.filter((m) => !before.includes(m)),
        removed: before.filter((m) => !members.has(m)),
        ...(displayName !== group.display_name ? { displayName } : {}),
        rolesChanged,
      },
    };
  });
}

export async function DeleteScimGroup(id: string): Promise<GroupWriteResult> {
  const groupId = parseGroupId(id);
  return await db.withTransaction(async () => {
    const group = await requireGroup(groupId);
    const members = await memberIdsOf(groupId);
    await db.deleteScimGroup(groupId);
    const rolesChanged = await syncRoles(members);
    return { status: 204, body: null, groupId, meta: { displayName: group.display_name, members, rolesChanged } };
  });
}

/** Ids from a removal list: anything numeric, managed or not, since removing a stranger changes nothing. */
function listedMemberIds(value: unknown[]): number[] {
  return value
    .map((entry) => (entry && typeof entry === "object" ? String((entry as Record<string, unknown>).value ?? "") : ""))
    .filter((v) => /^\d{1,10}$/.test(v))
    .map(Number);
}

function symmetricDifference(a: number[], b: number[]): number[] {
  return [...a.filter((x) => !b.includes(x)), ...b.filter((x) => !a.includes(x))];
}
