<<<<<<< HEAD
import { provisionOrgTemplates, provisionableOrgIds } from "../src/lib/server/db/provisionOrg.ts";
=======
import subscriptionAccountCodeTemplate from "../src/lib/server/templates/general/subscription_account_code_template.ts";
import subscriptionUpdateTemplate from "../src/lib/server/templates/general/subscription_update_template.ts";
import forgotPasswordTemplate from "../src/lib/server/templates/general/forgot_password_template.ts";
import inviteUserTemplate from "../src/lib/server/templates/general/invite_user_template.ts";
import verifyEmailTemplate from "../src/lib/server/templates/general/verify_email_template.ts";
import maintenanceUpdateTemplate from "../src/lib/server/templates/general/maintenance_update_template.ts";
>>>>>>> c9d5a27a6e2ef23e8fa1312301d6505d8d23f511
import type { Knex } from "knex";

/**
 * Each org's transactional email templates.
 *
 * A wrapper over `provisionOrgTemplates` as of I3b. This file used to repeat the
 * same twelve-line block five times, each asking `where({ template_id })` with
 * no org - a lookup that finds another org's row now that the primary key is
 * `(org_id, template_id)`.
 *
 * **Every org, not just the default one.** A template added after a tenant was
 * created never reached it, which is a transactional email that tenant cannot
 * send. Only missing templates are written; one a tenant has edited has a row
 * and is skipped.
 */
export async function seed(knex: Knex): Promise<void> {
<<<<<<< HEAD
  for (const orgId of await provisionableOrgIds(knex)) {
    await provisionOrgTemplates(knex, orgId);
=======
  // Check if the table has template_id 'subscription_account_code'
  let count = await knex("general_email_templates")
    .where({ template_id: subscriptionAccountCodeTemplate.template_id })
    .count("template_id as CNT")
    .first();
  if (count && count.CNT == 0) {
    await knex("general_email_templates").insert({
      template_id: subscriptionAccountCodeTemplate.template_id,
      template_subject: subscriptionAccountCodeTemplate.template_subject,
      template_html_body: subscriptionAccountCodeTemplate.template_html_body,
      template_text_body: subscriptionAccountCodeTemplate.template_text_body,
    });
  }

  count = await knex("general_email_templates")
    .where({ template_id: maintenanceUpdateTemplate.template_id })
    .count("template_id as CNT")
    .first();

  if (count && count.CNT == 0) {
    const source = await knex("general_email_templates")
      .where({ template_id: subscriptionUpdateTemplate.template_id })
      .select("template_subject", "template_html_body", "template_text_body")
      .first();
    const content = source ?? maintenanceUpdateTemplate;
    await knex("general_email_templates").insert({
      template_id: maintenanceUpdateTemplate.template_id,
      template_subject: content.template_subject,
      template_html_body: content.template_html_body,
      template_text_body: content.template_text_body,
    });
  }

  count = await knex("general_email_templates")
    .where({ template_id: subscriptionUpdateTemplate.template_id })
    .count("template_id as CNT")
    .first();

  if (count && count.CNT == 0) {
    await knex("general_email_templates").insert({
      template_id: subscriptionUpdateTemplate.template_id,
      template_subject: subscriptionUpdateTemplate.template_subject,
      template_html_body: subscriptionUpdateTemplate.template_html_body,
      template_text_body: subscriptionUpdateTemplate.template_text_body,
    });
  }
  count = await knex("general_email_templates")
    .where({ template_id: forgotPasswordTemplate.template_id })
    .count("template_id as CNT")
    .first();

  if (count && count.CNT == 0) {
    await knex("general_email_templates").insert({
      template_id: forgotPasswordTemplate.template_id,
      template_subject: forgotPasswordTemplate.template_subject,
      template_html_body: forgotPasswordTemplate.template_html_body,
      template_text_body: forgotPasswordTemplate.template_text_body,
    });
  }
  count = await knex("general_email_templates")
    .where({ template_id: inviteUserTemplate.template_id })
    .count("template_id as CNT")
    .first();

  if (count && count.CNT == 0) {
    await knex("general_email_templates").insert({
      template_id: inviteUserTemplate.template_id,
      template_subject: inviteUserTemplate.template_subject,
      template_html_body: inviteUserTemplate.template_html_body,
      template_text_body: inviteUserTemplate.template_text_body,
    });
  }

  count = await knex("general_email_templates")
    .where({ template_id: verifyEmailTemplate.template_id })
    .count("template_id as CNT")
    .first();

  if (count && count.CNT == 0) {
    await knex("general_email_templates").insert({
      template_id: verifyEmailTemplate.template_id,
      template_subject: verifyEmailTemplate.template_subject,
      template_html_body: verifyEmailTemplate.template_html_body,
      template_text_body: verifyEmailTemplate.template_text_body,
    });
>>>>>>> c9d5a27a6e2ef23e8fa1312301d6505d8d23f511
  }
}
