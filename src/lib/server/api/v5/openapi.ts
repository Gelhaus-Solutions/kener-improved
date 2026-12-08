import { resolvedPermission } from "../../manage/middleware/authorize.js";
import { isApiAction } from "../../manage/registry.js";
import type { AnyActionDefinition } from "../../manage/types.js";

/**
 * The OpenAPI document for `/api/v5/actions` (KENER-72), built from the action
 * registry rather than written by hand, so it cannot describe an action that
 * does not exist or miss one that does.
 *
 * Each action carries the permission `authorize` checks, as
 * `x-kener-permission`: the scope a key needs, and the permission a role needs
 * to do the same in the dashboard. `x-kener-not-exposed` lists every registered
 * action a key cannot run yet, which is what makes parity with the dashboard
 * checkable.
 *
 * Request bodies are open objects: an action's `schema` is a validating
 * function, not a description of its shape.
 */

/** `getMonitoringDataPaginated` -> "Get monitoring data paginated". */
export function summaryOf(action: string): string {
  const words = action.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const ERROR_RESPONSE = {
  description: "The request was refused or failed.",
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
};

export function buildOpenApiDocument(definitions: AnyActionDefinition[], basePath: string): Record<string, unknown> {
  const exposed = definitions.filter(isApiAction);
  const paths: Record<string, unknown> = {};

  for (const def of exposed) {
    const permission = resolvedPermission(def.action, def);
    paths[`${basePath}/api/v5/actions/${def.action}`] = {
      post: {
        operationId: def.action,
        summary: summaryOf(def.action),
        tags: ["actions"],
        // `null` is authenticated-is-enough, as in the permission map.
        "x-kener-permission": permission ?? null,
        requestBody: {
          required: false,
          content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
        },
        responses: {
          "200": { description: "The action's result.", content: { "application/json": { schema: {} } } },
          "400": ERROR_RESPONSE,
          "401": ERROR_RESPONSE,
          "403": ERROR_RESPONSE,
          "404": ERROR_RESPONSE,
          "500": ERROR_RESPONSE,
        },
      },
    };
  }

  return {
    openapi: "3.1.0",
    info: { title: "Kener API v5 actions", version: "5" },
    security: [{ bearerAuth: [] }],
    paths,
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: { code: { type: "string" }, message: { type: "string" } },
            },
          },
        },
      },
    },
    "x-kener-not-exposed": definitions.filter((def) => !isApiAction(def)).map((def) => def.action),
  };
}
