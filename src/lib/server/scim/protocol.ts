/**
 * KENER-166. The SCIM 2.0 wire format (RFC 7643, RFC 7644): errors, list
 * responses, filters, paging and PATCH, independent of what is stored.
 */

export const SCHEMA_USER = "urn:ietf:params:scim:schemas:core:2.0:User";
export const SCHEMA_GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
export const SCHEMA_LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
export const SCHEMA_ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
export const SCHEMA_PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
export const SCHEMA_SPC = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig";
export const SCHEMA_RESOURCE_TYPE = "urn:ietf:params:scim:schemas:core:2.0:ResourceType";
export const SCHEMA_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Schema";

export const SCIM_CONTENT_TYPE = "application/scim+json";

/** The most resources one page returns, and the page size when none is asked for. */
export const MAX_RESULTS = 200;

export type ScimErrorType =
  | "invalidFilter"
  | "tooMany"
  | "uniqueness"
  | "mutability"
  | "invalidSyntax"
  | "invalidPath"
  | "noTarget"
  | "invalidValue"
  | "invalidVers"
  | "sensitive";

/** An error with the status and `scimType` the client is told (RFC 7644 3.12). */
export class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: ScimErrorType,
  ) {
    super(message);
    this.name = "ScimError";
  }
}

export function errorBody(status: number, detail: string, scimType?: ScimErrorType): Record<string, unknown> {
  return { schemas: [SCHEMA_ERROR], status: String(status), ...(scimType ? { scimType } : {}), detail };
}

export function listResponse(resources: unknown[], totalResults: number, startIndex: number): Record<string, unknown> {
  return {
    schemas: [SCHEMA_LIST],
    totalResults,
    itemsPerPage: resources.length,
    startIndex,
    Resources: resources,
  };
}

/** `startIndex` is 1-based; `count` 0 asks for the total only (RFC 7644 3.4.2.4). */
export function parsePaging(params: URLSearchParams): { startIndex: number; count: number } {
  const start = Number.parseInt(params.get("startIndex") ?? "1", 10);
  const rawCount = params.get("count");
  const count = rawCount === null ? MAX_RESULTS : Number.parseInt(rawCount, 10);
  return {
    startIndex: Number.isFinite(start) && start >= 1 ? start : 1,
    count: Number.isFinite(count) ? Math.min(Math.max(count, 0), MAX_RESULTS) : MAX_RESULTS,
  };
}

export interface EqualityFilter {
  /** The attribute path, lowercased: `username`, `externalid`, `emails.value`, `displayname`, `id`. */
  attribute: string;
  value: string;
}

/**
 * Parses the one filter form provisioning clients send: `attribute eq "value"`.
 *
 * authentik uses it to find a resource a create conflicted with, Entra and Okta
 * to look a user up before creating it. Anything richer is refused with
 * `invalidFilter` rather than half-understood, because a filter read wrongly
 * returns the wrong person.
 */
export function parseFilter(raw: string | null, allowed: readonly string[]): EqualityFilter | null {
  if (raw === null || raw.trim() === "") return null;
  const match = /^\s*([A-Za-z][\w.:]*)\s+eq\s+(?:"((?:[^"\\]|\\.)*)"|(true|false))\s*$/i.exec(raw);
  if (!match) throw new ScimError(400, "Only 'attribute eq \"value\"' filters are supported", "invalidFilter");
  // A fully qualified name ("urn:...:User:userName") names the same attribute.
  const attribute = match[1].replace(/^urn:ietf:params:scim:schemas:core:2\.0:(User|Group):/i, "").toLowerCase();
  if (!allowed.includes(attribute)) {
    throw new ScimError(400, `Filtering on '${match[1]}' is not supported`, "invalidFilter");
  }
  const value = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : match[3];
  return { attribute, value };
}

export interface PatchOperation {
  op: "add" | "replace" | "remove";
  path: string | null;
  value: unknown;
}

/** Reads a PatchOp body. Clients differ in the case of `op` ("Replace", "Add"), so it is folded. */
export function parsePatch(body: unknown): PatchOperation[] {
  if (!body || typeof body !== "object") throw new ScimError(400, "Body must be a PatchOp object", "invalidSyntax");
  const record = body as Record<string, unknown>;
  const operations = record.Operations ?? record.operations;
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new ScimError(400, "Operations must be a non-empty array", "invalidSyntax");
  }
  return operations.map((raw) => {
    if (!raw || typeof raw !== "object") throw new ScimError(400, "Each operation must be an object", "invalidSyntax");
    const op = String((raw as Record<string, unknown>).op ?? "").toLowerCase();
    if (op !== "add" && op !== "replace" && op !== "remove") {
      throw new ScimError(400, `Unknown operation '${String((raw as Record<string, unknown>).op)}'`, "invalidSyntax");
    }
    const path = (raw as Record<string, unknown>).path;
    if (path !== undefined && path !== null && typeof path !== "string") {
      throw new ScimError(400, "path must be a string", "invalidPath");
    }
    const value = (raw as Record<string, unknown>).value;
    if (op === "remove" && !path) throw new ScimError(400, "remove needs a path", "noTarget");
    if (op !== "remove" && !path && (!value || typeof value !== "object" || Array.isArray(value))) {
      throw new ScimError(400, `${op} without a path needs an object value`, "invalidValue");
    }
    return { op, path: path ? path.trim() : null, value };
  });
}

/**
 * A SCIM boolean. Entra sends `"False"` and `"True"` as strings; anything else
 * that is not a boolean is refused rather than read as truthy.
 */
export function readBoolean(value: unknown, attribute: string): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && /^(true|false)$/i.test(value.trim())) return value.trim().toLowerCase() === "true";
  throw new ScimError(400, `${attribute} must be a boolean`, "invalidValue");
}

/** `members[value eq "12"]` and `emails[type eq "work"]`: a multi-valued attribute narrowed by one comparison. */
export function parseValuePath(path: string): { attribute: string; filter: EqualityFilter; sub: string | null } | null {
  const match =
    /^([A-Za-z]\w*)\[\s*([A-Za-z]\w*)\s+eq\s+(?:"((?:[^"\\]|\\.)*)"|(true|false))\s*\](?:\.([A-Za-z]\w*))?$/i.exec(
      path,
    );
  if (!match) return null;
  return {
    attribute: match[1].toLowerCase(),
    filter: {
      attribute: match[2].toLowerCase(),
      value: match[3] !== undefined ? match[3].replace(/\\(.)/g, "$1") : match[4].toLowerCase(),
    },
    sub: match[5] ? match[5].toLowerCase() : null,
  };
}

export function serviceProviderConfig(docsUrl: string): Record<string, unknown> {
  return {
    schemas: [SCHEMA_SPC],
    documentationUri: docsUrl,
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: MAX_RESULTS },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        type: "oauthbearertoken",
        name: "Bearer token",
        description: "The organisation's SCIM token, sent as 'Authorization: Bearer <token>'",
        specUri: "https://www.rfc-editor.org/rfc/rfc6750",
        documentationUri: docsUrl,
        primary: true,
      },
    ],
    meta: { resourceType: "ServiceProviderConfig" },
  };
}

export function resourceTypes(baseUrl: string): Record<string, unknown>[] {
  return [
    {
      schemas: [SCHEMA_RESOURCE_TYPE],
      id: "User",
      name: "User",
      endpoint: "/Users",
      description: "A person in this organisation",
      schema: SCHEMA_USER,
      meta: { resourceType: "ResourceType", location: `${baseUrl}/ResourceTypes/User` },
    },
    {
      schemas: [SCHEMA_RESOURCE_TYPE],
      id: "Group",
      name: "Group",
      endpoint: "/Groups",
      description: "A group, mapped to roles through the OIDC group mappings",
      schema: SCHEMA_GROUP,
      meta: { resourceType: "ResourceType", location: `${baseUrl}/ResourceTypes/Group` },
    },
  ];
}

const attr = (name: string, type: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name,
  type,
  multiValued: false,
  required: false,
  caseExact: false,
  mutability: "readWrite",
  returned: "default",
  uniqueness: "none",
  ...extra,
});

export function schemas(baseUrl: string): Record<string, unknown>[] {
  return [
    {
      schemas: [SCHEMA_SCHEMA],
      id: SCHEMA_USER,
      name: "User",
      description: "User account",
      attributes: [
        attr("userName", "string", { required: true, uniqueness: "server" }),
        attr("externalId", "string", { caseExact: true, required: true }),
        attr("name", "complex", {
          subAttributes: [attr("formatted", "string"), attr("givenName", "string"), attr("familyName", "string")],
        }),
        attr("displayName", "string"),
        attr("active", "boolean"),
        attr("emails", "complex", {
          multiValued: true,
          subAttributes: [attr("value", "string"), attr("type", "string"), attr("primary", "boolean")],
        }),
      ],
      meta: { resourceType: "Schema", location: `${baseUrl}/Schemas/${SCHEMA_USER}` },
    },
    {
      schemas: [SCHEMA_SCHEMA],
      id: SCHEMA_GROUP,
      name: "Group",
      description: "Group",
      attributes: [
        attr("displayName", "string", { required: true, uniqueness: "server" }),
        attr("externalId", "string", { caseExact: true }),
        attr("members", "complex", {
          multiValued: true,
          subAttributes: [attr("value", "string", { mutability: "immutable" }), attr("display", "string")],
        }),
      ],
      meta: { resourceType: "Schema", location: `${baseUrl}/Schemas/${SCHEMA_GROUP}` },
    },
  ];
}
