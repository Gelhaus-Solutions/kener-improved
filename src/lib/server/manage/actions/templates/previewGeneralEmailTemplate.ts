import {
  PreviewGeneralEmailTemplate,
  TemplatePreviewError,
  type TemplateDraft,
} from "$lib/server/controllers/templatePreview.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload extends TemplateDraft {
  templateId?: string;
}

/** KENER-90. A template rendered with sample data, the unsaved edits included when sent. */
export default {
  action: "previewGeneralEmailTemplate",
  handler: async (data: Payload) => {
    if (!data.templateId) throw new ActionError(400, "Template ID is required");
    try {
      return await PreviewGeneralEmailTemplate(String(data.templateId), {
        template_subject: data.template_subject,
        template_html_body: data.template_html_body,
        template_text_body: data.template_text_body,
      });
    } catch (err) {
      if (err instanceof TemplatePreviewError) throw new ActionError(err.status, err.message);
      throw err;
    }
  },
} satisfies ActionDefinition<Payload>;
