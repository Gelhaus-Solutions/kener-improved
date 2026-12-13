import { ResetGeneralEmailTemplate, TemplatePreviewError } from "$lib/server/controllers/templatePreview.js";
import { GetGeneralEmailTemplateById } from "$lib/server/controllers/generalTemplateController.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  templateId?: string;
}

/** KENER-90. Puts a template back to the text it shipped with. */
export default {
  action: "resetGeneralEmailTemplate",
  audit: {
    targetType: "email_template",
    snapshot: async (data) =>
      data.templateId ? await GetGeneralEmailTemplateById(String(data.templateId)) : undefined,
  },
  handler: async (data: Payload) => {
    if (!data.templateId) throw new ActionError(400, "Template ID is required");
    try {
      return await ResetGeneralEmailTemplate(String(data.templateId));
    } catch (err) {
      if (err instanceof TemplatePreviewError) throw new ActionError(err.status, err.message);
      throw err;
    }
  },
} satisfies ActionDefinition<Payload>;
