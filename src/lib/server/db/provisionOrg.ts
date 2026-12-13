import type { Knex } from "knex";
import monitorSeed from "./seedMonitorData.ts";
import seedPagesData from "./seedPagesData.ts";
import seedSiteData from "./seedSiteData.ts";
// `.ts`, not `.js`, like `seedSiteData.ts` above and for the same reason: this
// module is loaded by `knex seed:run`, which runs raw Node ESM with no TypeScript
// resolution, so a `.js` specifier has to name a file that actually exists.
// Getting this wrong fails only at boot, inside the seed, with ERR_MODULE_NOT_FOUND.
import { INSTANCE_ORG_ID, isOrgOnly } from "../controllers/siteDataScope.ts";
import subscriptionAccountCodeTemplate from "../templates/general/subscription_account_code_template.ts";
import subscriptionUpdateTemplate from "../templates/general/subscription_update_template.ts";
import forgotPasswordTemplate from "../templates/general/forgot_password_template.ts";
import inviteUserTemplate from "../templates/general/invite_user_template.ts";
import verifyEmailTemplate from "../templates/general/verify_email_template.ts";
import { permissions } from "../../allPerms.ts";
import { orgPermissions } from "../../orgPerms.ts";
import { tagFromSlug } from "./monitorSlug.ts";

/**
 * Seeding a single organisation.
 *
 * The seeds under `seeds/` all asked "is this table empty?" and stopped there.
 * That was correct while there was exactly one org and is wrong the moment there
 * are two: the second org would find the table non-empty and silently provision
 * nothing, arriving with no monitors and no roles. Every check is now scoped to
 * an org, and the per-org work lives here so that creating an org (I3f) runs the
 * same code a fresh install does rather than a second copy of it that drifts.
 *
 * **Complete as of I3b.** Pages, site data and email templates used to be
 * missing here because `pages.page_path`, `site_data.key` and
 * `general_email_templates.template_id` were globally unique, so a second org's
 * home page (path `""`) or its copy of `siteName` collided with the default
 * org's on insert. I3b made all three keys per-org, so the provisioning that was
 * waiting on it now lives here too.
 *
 * The `seeds/` files are thin wrappers that call into this module with
 * `DEFAULT_ORG_ID`. That is the point: a fresh install and a newly created org
 * run the same code, so the two cannot drift.
 */

/** The org that owns everything predating tenancy. Mirrors `DEFAULT_ORG_ID` in eventContext.ts. */
export const DEFAULT_ORG_ID = 1;

/** The three roles every org gets, matching what `seeds/roles.ts` has always created. */
const READONLY_ROLES = [
  { key: "admin", role_name: "Administrator" },
  { key: "editor", role_name: "Editor" },
  { key: "member", role_name: "Member" },
];

const allPermissionIds = permissions.map((p) => p.id);
const readPermissionIds = allPermissionIds.filter((id) => id.endsWith(".read"));
const orgPermissionIdList = orgPermissions.map((p) => p.id);

/**
 * Which permissions each role key gets.
 *
 * Identical to the mapping `seeds/roles.ts` has always used, including the
 * deliberate choice not to fan fork permissions out to `member` by the
 * ".read goes to member" rule: `audit.read` reaching everybody because of how it
 * is spelled is a real access decision, not a naming coincidence.
 */
export const ROLE_PERMISSIONS: Record<string, string[]> = {
  admin: [...allPermissionIds, ...orgPermissionIdList],
  editor: allPermissionIds.filter((id) => id !== "api_keys.delete"),
  member: readPermissionIds,
};

/**
 * The primary key for a role in an org.
 *
 * The default org keeps the bare keys (`admin`), which is what makes this
 * migration invisible: every existing `users_roles` row, every seed and every
 * `getRoleById` call site keeps working untouched. Later orgs get namespaced
 * ids so the global string primary key still holds, while `role_key` carries
 * the name the UI shows.
 */
export function roleIdFor(orgId: number, roleKey: string): string {
  return orgId === DEFAULT_ORG_ID ? roleKey : `o${orgId}_${roleKey}`;
}

/** Creates this org's roles and grants, without disturbing any other org's. */
export async function provisionOrgRoles(knex: Knex, orgId: number): Promise<void> {
  const existingPermRows: Array<{ id: string }> = await knex("permissions").select("id");
  const existingPermIds = new Set(existingPermRows.map((p) => p.id));

  for (const role of READONLY_ROLES) {
    const roleId = roleIdFor(orgId, role.key);

    const existing = await knex("roles").where("id", roleId).first();
    if (!existing) {
      await knex("roles").insert({
        id: roleId,
        role_key: role.key,
        org_id: orgId,
        role_name: role.role_name,
        readonly: 1,
        status: "ACTIVE",
        created_at: knex.fn.now(),
        updated_at: knex.fn.now(),
      });
    }

    // Only grant permissions that exist, so this is safe to run before or after
    // the permissions vocabulary is seeded.
    const wanted = (ROLE_PERMISSIONS[role.key] ?? []).filter((id) => existingPermIds.has(id));
    const held: Array<{ permissions_id: string }> = await knex("roles_permissions")
      .where("roles_id", roleId)
      .select("permissions_id");
    const heldSet = new Set(held.map((h) => h.permissions_id));

    for (const permissionId of wanted) {
      if (heldSet.has(permissionId)) continue;
      await knex("roles_permissions").insert({
        roles_id: roleId,
        permissions_id: permissionId,
        org_id: orgId,
        status: "ACTIVE",
        created_at: knex.fn.now(),
        updated_at: knex.fn.now(),
      });
    }
  }
}

/**
 * Creates this org's starter monitors.
 *
 * `tag` is built from the org's `tag_prefix` plus the slug, which is what keeps
 * it globally unique across orgs while the slug stays the per-org name. The
 * default org's prefix is empty, so its tags are exactly the slugs and are
 * byte-identical to what every existing install already has.
 */
export async function provisionOrgMonitors(knex: Knex, orgId: number): Promise<void> {
  const org = await knex("orgs").where("id", orgId).first();
  const prefix: string = org?.tag_prefix ?? "";

  const existing = await knex("monitors").where("org_id", orgId).count({ c: "*" }).first();
  if (Number((existing as { c: string | number } | undefined)?.c ?? 0) > 0) return;

  for (const monitor of monitorSeed) {
    const slug = monitor.tag;
    const tag = tagFromSlug(slug, prefix);

    await knex("monitors").insert({
      org_id: orgId,
      tag,
      slug,
      name: monitor.name,
      description: monitor.description,
      image: monitor.image,
      cron: monitor.cron,
      default_status: monitor.default_status,
      status: monitor.status,
      category_name: monitor.category_name,
      monitor_type: monitor.monitor_type,
      type_data: monitor.type_data,
      day_degraded_minimum_count: monitor.day_degraded_minimum_count,
      day_down_minimum_count: monitor.day_down_minimum_count,
      include_degraded_in_downtime: monitor.include_degraded_in_downtime,
      is_hidden: monitor.is_hidden || "NO",
      monitor_settings_json: monitor.monitor_settings_json || null,
      created_at: knex.fn.now(),
      updated_at: knex.fn.now(),
    });
  }
}

/**
 * Creates this org's starter pages and attaches its starter monitors to the home page.
 *
 * The monitor lookups go through the org's `tag_prefix`, because `monitors.tag`
 * is still globally unique and a second org's copy of `earth` is `beta_earth`.
 * Looking up the bare tag would attach the *default org's* monitor to a new
 * tenant's page, which is the exact failure the old code was avoiding by not
 * existing.
 */
export async function provisionOrgPages(knex: Knex, orgId: number): Promise<void> {
  const existing = await knex("pages").where("org_id", orgId).count({ c: "*" }).first();
  if (Number((existing as { c: string | number } | undefined)?.c ?? 0) > 0) return;

  const org = await knex("orgs").where("id", orgId).first();
  const prefix: string = org?.tag_prefix ?? "";
  const taggedAs = (slug: string) => tagFromSlug(slug, prefix);

  for (const page of seedPagesData) {
    const [insertedPage] = await knex("pages")
      .insert({
        org_id: orgId,
        page_path: page.page_path,
        page_title: page.page_title,
        page_header: page.page_header,
        page_subheader: page.page_subheader,
        page_logo: page.page_logo,
        page_settings_json: page.page_settings_json,
        created_at: knex.fn.now(),
        updated_at: knex.fn.now(),
      })
      .returning("id");

    if (page.page_path !== "") continue;

    const pageId = typeof insertedPage === "object" ? insertedPage.id : insertedPage;
    let position = 0;
    for (const slug of ["earth", "kener"]) {
      const tag = taggedAs(slug);
      const monitor = await knex("monitors").where({ tag, org_id: orgId }).first();
      if (!monitor) continue;
      await knex("pages_monitors").insert({
        org_id: orgId,
        page_id: pageId,
        monitor_tag: tag,
        monitor_settings_json: "",
        position,
        created_at: knex.fn.now(),
        updated_at: knex.fn.now(),
      });
      position++;
    }
  }
}

/**
 * Settings that a migration introduced rather than `seedSiteData`, and their defaults.
 *
 * Both were seeded by a one-off migration into whatever org existed at the time,
 * and neither code fallback is the value the default org actually got:
 *
 *   - `mfaPolicy` falls back to `local_only`, which would silently make a second
 *     factor **mandatory** for every password user. A2b changed the seeded
 *     default to `none` precisely to avoid forcing enrolment on people who had
 *     not asked for it.
 *   - `eventBusConsumers` falls back to an empty map, so every consumer would
 *     take its built-in declared mode instead of the instance's chosen ones.
 *
 * Both are instance-scoped as of I3g, so these now reach the instance layer
 * rather than each org. They are kept here, beside the rest of the defaults,
 * because the question they answer is still "what does a fresh install need".
 */
const MIGRATION_SEEDED_DEFAULTS: Record<string, { value: string; data_type: string }> = {
  mfaPolicy: { value: "none", data_type: "string" },
  eventBusConsumers: {
    value: JSON.stringify({ audit: "live", webhook: "live", email: "live", subscribers: "shadow", triggers: "shadow" }),
    data_type: "object",
  },
};

/**
 * Fills the instance layer from the shipped defaults (I3g).
 *
 * **Every key, even the ones no org will ever override.** A hole in the instance
 * layer would make "inherited" and "configured nowhere" indistinguishable: a
 * reader finding no row could not tell whether the setting had a default at all.
 *
 * Only missing keys are written, so an operator's edited default survives every
 * boot. This is also what delivers a *newly added* key to an existing install -
 * the seeds re-run on every boot, and this is the only thing that reaches the
 * instance layer afterwards.
 *
 * **Not every registered key has a default here, and that is correct.**
 * `siteDataKeys` registers more keys than `seedSiteData` ships values for -
 * `monitorSort`, `incidentGroupView`, the captcha and analytics providers - and
 * those legitimately have no row until somebody sets one. The set this function
 * writes is the set `check-org-provisioning` asserts, which is why it is
 * exported rather than rebuilt there: a second copy of the list would be a way
 * to be out of date about exactly the thing being checked.
 */
export function instanceSiteDataDefaults(): Record<string, { value: string; data_type: string }> {
  const defaults: Record<string, { value: string; data_type: string }> = { ...MIGRATION_SEEDED_DEFAULTS };

  const seeded = seedSiteData as Record<string, unknown>;
  for (const key of Object.keys(seeded)) {
    // An org-only key has no instance value: a row here is one nothing reads.
    if (isOrgOnly(key)) continue;
    const value = seeded[key];
    const data_type = typeof value;
    defaults[key] = { value: data_type === "object" ? JSON.stringify(value) : String(value), data_type };
  }
  return defaults;
}

export async function provisionInstanceSiteData(knex: Knex): Promise<void> {
  for (const [key, entry] of Object.entries(instanceSiteDataDefaults())) {
    const existing = await knex("site_data").where({ key, org_id: INSTANCE_ORG_ID }).first();
    if (existing) continue;
    await knex("site_data").insert({
      key,
      value: entry.value,
      data_type: entry.data_type,
      org_id: INSTANCE_ORG_ID,
    });
  }
}

/**
 * An org's own `site_data` rows: deliberately none (I3g).
 *
 * **This used to write a full copy of every key into every org, and that is
 * exactly what I3g removes.** A copy meant the overlay could never do anything:
 * an org's own row always won, so an instance default was invisible the moment
 * an org existed, and changing one reached nobody. A new org now starts with no
 * rows at all and inherits everything, storing a row only for a setting somebody
 * actually changes.
 *
 * Kept as a named no-op rather than deleted from `provisionOrg`, because "a new
 * org gets no site data, on purpose" is a fact worth being able to read at the
 * place somebody will look for it.
 */
export async function provisionOrgSiteData(_knex: Knex, _orgId: number): Promise<void> {
  // Nothing. See above.
}

/** The templates every org starts with, in the order the seed created them. */
export const STARTER_TEMPLATES = [
  subscriptionAccountCodeTemplate,
  subscriptionUpdateTemplate,
  forgotPasswordTemplate,
  inviteUserTemplate,
  verifyEmailTemplate,
];

/**
 * Creates this org's copy of the transactional email templates.
 *
 * Same org-scoped lookup, for the same reason: `general_email_templates` is
 * keyed on `(org_id, template_id)` as of I3b, and a lookup by `template_id`
 * alone would find another org's row.
 */
export async function provisionOrgTemplates(knex: Knex, orgId: number): Promise<void> {
  for (const template of STARTER_TEMPLATES) {
    const existing = await knex("general_email_templates")
      .where({ template_id: template.template_id, org_id: orgId })
      .first();
    if (existing) continue;

    await knex("general_email_templates").insert({
      org_id: orgId,
      template_id: template.template_id,
      template_subject: template.template_subject,
      template_html_body: template.template_html_body,
      template_text_body: template.template_text_body,
    });
  }
}

/**
 * Everything a newly created org needs to be usable.
 *
 * I3e/I3f call this when an operator creates an org. It is deliberately unused
 * until then: extracting it while there is still exactly one org, and the
 * behaviour can be compared against the old seeds row for row, is far safer than
 * retrofitting it alongside the UI that first depends on it.
 *
 * Order matters. Monitors come before pages because the home page attaches them,
 * and roles come first because everything else is meaningless without somebody
 * able to administer it.
 */
/**
 * Every org a boot-time seed should top up, always including the default.
 *
 * **The seeds are the only thing that reaches an org after it is created.** An
 * org gets what `provisionOrg` gave it on the day it was made, and the three
 * seeds that re-run on every boot are what deliver anything added afterwards -
 * a new permission, a new `site_data` key, a new email template. All three used
 * to top up `DEFAULT_ORG_ID` alone, which made every tenant except the first one
 * a snapshot of whatever the product looked like on its creation date.
 *
 * The visible version of that was `slo.read` and `reports.read`: added after the
 * second org existed, granted to org 1 on the next boot, granted to nobody else
 * ever, and the SLOs and Reports entries simply absent from that tenant's
 * sidebar because `canReachRoute` fails closed and an unreachable nav item is
 * filtered out rather than disabled.
 *
 * The default org is included explicitly rather than read from the table,
 * because a fresh install seeds before any `orgs` row exists.
 */
export async function provisionableOrgIds(knex: Knex): Promise<number[]> {
  const ids = new Set<number>([DEFAULT_ORG_ID]);
  if (await knex.schema.hasTable("orgs")) {
    // Suspended orgs included deliberately: skipping them only defers the same
    // gap to whenever one is reactivated.
    // The instance sentinel is not an org: it holds the defaults every real org
    // inherits, and provisioning it with roles, monitors and pages would create
    // a phantom tenant nothing can reach.
    const rows: Array<{ id: number }> = await knex("orgs").whereNot({ id: INSTANCE_ORG_ID }).select("id");
    for (const row of rows) ids.add(Number(row.id));
  }
  return [...ids];
}

export async function provisionOrg(knex: Knex, orgId: number): Promise<void> {
  await provisionOrgRoles(knex, orgId);
  await provisionOrgMonitors(knex, orgId);
  await provisionOrgPages(knex, orgId);
  await provisionOrgSiteData(knex, orgId);
  await provisionOrgTemplates(knex, orgId);
}
