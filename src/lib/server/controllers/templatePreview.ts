import Mustache from "mustache";
import striptags from "striptags";
import db from "$lib/server/db/db";
import { STARTER_TEMPLATES } from "$lib/server/db/provisionOrg";
import { GetAllSiteData } from "$lib/server/controllers/siteDataController";
import { siteDataToVariables } from "$lib/server/notification/notification_utils";

/**
 * KENER-90 (E7). Render a general email template with sample data before it is
 * sent for real, and put one back to the text it shipped with.
 */

/** Sample values for what each template fills in beyond the site's own variables. */
export const TEMPLATE_SAMPLE_VARIABLES: Record<string, Record<string, string>> = {
  forgot_password: { reset_link: "https://status.example.com/account/reset?token=sample" },
  invite_user: { invitation_link: "https://status.example.com/account/invitation?token=sample" },
  verify_email: { verification_link: "https://status.example.com/account/verify?token=sample" },
  subscription_account_code: { email_code: "123456" },
  subscription_update: {
    title: "Elevated API errors",
    update_subject: "[#42:IDENTIFIED] Elevated API errors",
    update_text: "We have found the cause and are rolling out a fix.",
    cta_text: "View incident",
    cta_url: "https://status.example.com/incidents/42",
  },
};

export class TemplatePreviewError extends Error {
  constructor(
    public status: 400 | 404,
    message: string,
  ) {
    super(message);
  }
}

export interface TemplateDraft {
  template_subject?: unknown;
  template_html_body?: unknown;
  template_text_body?: unknown;
}

export interface TemplatePreview {
  subject: string;
  html: string;
  text: string;
  /** The variables the preview filled in, so an editor can list them. */
  variables: string[];
}

const pick = (draft: unknown, stored: string | null | undefined): string =>
  typeof draft === "string" ? draft : (stored ?? "");

/** Renders exactly as `email_notification.ts` sends: Mustache, and a text body stripped from the HTML when blank. */
export async function PreviewGeneralEmailTemplate(
  templateId: string,
  draft: TemplateDraft = {},
): Promise<TemplatePreview> {
  const stored = await db.getEmailTemplateById(templateId);
  if (!stored) throw new TemplatePreviewError(404, `Template with ID ${templateId} not found`);

  const variables = {
    ...siteDataToVariables(await GetAllSiteData()),
    ...(TEMPLATE_SAMPLE_VARIABLES[templateId] ?? {}),
  };
  const subject = pick(draft.template_subject, stored.template_subject);
  const htmlSource = pick(draft.template_html_body, stored.template_html_body);
  const textSource = pick(draft.template_text_body, stored.template_text_body);
  try {
    const html = Mustache.render(htmlSource, variables);
    return {
      subject: Mustache.render(subject, variables),
      html,
      text: textSource ? Mustache.render(textSource, variables) : striptags(html),
      variables: Object.keys(variables).sort(),
    };
  } catch (err) {
    throw new TemplatePreviewError(400, `The template does not render: ${(err as Error).message}`);
  }
}

/** Puts a template back to the text it shipped with. */
export async function ResetGeneralEmailTemplate(templateId: string): Promise<{ success: boolean }> {
  const starter = STARTER_TEMPLATES.find((t) => t.template_id === templateId);
  if (!starter) throw new TemplatePreviewError(404, `Template with ID ${templateId} has no default`);
  if (!(await db.getEmailTemplateById(templateId))) {
    throw new TemplatePreviewError(404, `Template with ID ${templateId} not found`);
  }
  await db.updateEmailTemplate(templateId, {
    template_subject: starter.template_subject,
    template_html_body: starter.template_html_body,
    template_text_body: starter.template_text_body,
  });
  return { success: true };
}
