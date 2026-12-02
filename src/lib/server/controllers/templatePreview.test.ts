import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-90 (E7): preview and reset of the general email templates.

// TEST_DATABASE_URL=postgresql://… or mysql://… runs this file on that engine instead of in-memory SQLite.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});
vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  if (process.env.TEST_DATABASE_URL) {
    const { default: knexOb } = await import("../../../../knexfile");
    return { default: new DbImpl(knexOb) };
  }
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});
vi.mock("$lib/server/cache/cache", () => ({
  getCache: async (_key: string, fetcher?: () => unknown) => (fetcher ? await fetcher() : null),
  setCache: async () => {},
  deleteCache: async () => {},
}));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { InvalidateSiteDataCache } from "$lib/server/cache/siteDataCache";
import { resolvedPermission } from "$lib/server/manage/middleware/authorize";
import { ActionError } from "$lib/server/manage/types";
import previewGeneralEmailTemplate from "$lib/server/manage/actions/templates/previewGeneralEmailTemplate";
import resetGeneralEmailTemplate from "$lib/server/manage/actions/templates/resetGeneralEmailTemplate";
import forgotPassword from "$lib/server/templates/general/forgot_password_template";
import { seed as seedSiteData } from "../../../../seeds/site_data";
import { seed as seedTemplates } from "../../../../seeds/generate_template";
import { PreviewGeneralEmailTemplate, ResetGeneralEmailTemplate, TemplatePreviewError } from "./templatePreview";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);

const refusal = async (promise: Promise<unknown>) => {
  const err = await promise.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(TemplatePreviewError);
  return err as TemplatePreviewError;
};

beforeAll(async () => {
  enterOrg(DEFAULT_ORG_ID);
  await knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => Object.keys(migrations).sort(),
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  });
  await knex("site_data").del();
  await seedSiteData(knex);
  await knex("site_data").where({ key: "siteName" }).update({ value: "Acme Status" });
  await InvalidateSiteDataCache();
});

beforeEach(async () => {
  await knex("general_email_templates").del();
  await seedTemplates(knex);
});

afterAll(async () => {
  await knex.destroy();
});

describe("PreviewGeneralEmailTemplate", () => {
  it("renders the stored template with the site's name and a sample link", async () => {
    const preview = await PreviewGeneralEmailTemplate("forgot_password");
    expect(preview.subject).toBe("Acme Status - Reset Your Password");
    // HTML-escaped, as Mustache escapes it in a real send.
    expect(preview.html).toContain("account&#x2F;reset?token&#x3D;sample");
    expect(preview.html).not.toContain("{{");
    expect(preview.variables).toEqual(expect.arrayContaining(["reset_link", "site_name", "site_logo_url"]));
  });

  it("renders unsaved edits, and strips the HTML for a blank text body as a real send does", async () => {
    const preview = await PreviewGeneralEmailTemplate("subscription_account_code", {
      template_subject: "Your code for {{site_name}}",
      template_html_body: "<p>Code: <b>{{email_code}}</b></p>",
      template_text_body: "",
    });
    expect(preview).toMatchObject({ subject: "Your code for Acme Status", text: "Code: 123456" });
    expect((await db.getEmailTemplateById("subscription_account_code"))!.template_subject).not.toBe(
      "Your code for {{site_name}}",
    );
  });

  it("refuses a template that will not render and one that does not exist", async () => {
    const broken = await refusal(PreviewGeneralEmailTemplate("invite_user", { template_html_body: "{{#open}}" }));
    expect(broken.status).toBe(400);
    expect((await refusal(PreviewGeneralEmailTemplate("nope"))).status).toBe(404);
  });
});

describe("ResetGeneralEmailTemplate", () => {
  it("puts an edited template back to the text it shipped with", async () => {
    await db.updateEmailTemplate("forgot_password", { template_subject: "Edited", template_text_body: "Edited" });
    await ResetGeneralEmailTemplate("forgot_password");
    const row = await db.getEmailTemplateById("forgot_password");
    expect(row).toMatchObject({
      template_subject: forgotPassword.template_subject,
      template_text_body: forgotPassword.template_text_body,
    });
    expect(row!.template_html_body).toBe(forgotPassword.template_html_body);
    expect((await refusal(ResetGeneralEmailTemplate("nope"))).status).toBe(404);
  });
});

describe("the dashboard actions", () => {
  it("need the email template permissions and answer refusals with their status", async () => {
    expect(resolvedPermission("previewGeneralEmailTemplate", previewGeneralEmailTemplate)).toBe("email_templates.read");
    expect(resolvedPermission("resetGeneralEmailTemplate", resetGeneralEmailTemplate)).toBe("email_templates.write");
    expect(await previewGeneralEmailTemplate.handler({ templateId: "verify_email" })).toMatchObject({
      subject: expect.any(String),
    });
    const missing = await Promise.resolve(resetGeneralEmailTemplate.handler({ templateId: "nope" })).catch(
      (e: unknown) => e,
    );
    expect(missing).toBeInstanceOf(ActionError);
    expect((missing as ActionError).status).toBe(404);
  });
});
