import { describe, expect, it } from "vitest";
import { buildOpenApiDocument, summaryOf } from "./openapi.js";
import { registeredDefinitions } from "../../manage/registry.js";
import type { AnyActionDefinition } from "../../manage/types.js";

// KENER-72: the v5 action surface, described from the registry.

const handler = async () => ({});
const defs: AnyActionDefinition[] = [
  { action: "getIncidents", api: true, handler },
  { action: "createIncident", api: true, handler },
  { action: "acknowledgeIncident", handler },
  { action: "createOrganisation", api: true, superadmin: true, permission: null, handler },
];

type Operation = { post: { operationId: string; summary: string; "x-kener-permission": string | null } };
const docOf = (list: AnyActionDefinition[], base = "") =>
  buildOpenApiDocument(list, base) as { paths: Record<string, Operation>; "x-kener-not-exposed": string[] };

describe("buildOpenApiDocument", () => {
  it("lists each action offered to keys, with the permission authorize checks", () => {
    const { paths } = docOf(defs);
    expect(Object.keys(paths)).toEqual(["/api/v5/actions/getIncidents", "/api/v5/actions/createIncident"]);
    expect(paths["/api/v5/actions/getIncidents"].post).toMatchObject({
      operationId: "getIncidents",
      summary: "Get incidents",
      "x-kener-permission": "incidents.read",
    });
    expect(paths["/api/v5/actions/createIncident"].post["x-kener-permission"]).toBe("incidents.write");
  });

  it("names every action a key cannot run, superadmin ones included", () => {
    expect(docOf(defs)["x-kener-not-exposed"]).toEqual(["acknowledgeIncident", "createOrganisation"]);
  });

  it("puts the base path in front of every path", () => {
    expect(Object.keys(docOf(defs.slice(0, 1), "/status").paths)).toEqual(["/status/api/v5/actions/getIncidents"]);
  });

  it("covers the whole registry, each action once", () => {
    const all = registeredDefinitions();
    const doc = docOf(all);
    expect(Object.keys(doc.paths).length + doc["x-kener-not-exposed"].length).toBe(all.length);
    expect(doc.paths["/api/v5/actions/createMaintenance"]).toBeDefined();
    expect(doc["x-kener-not-exposed"]).toContain("acknowledgeIncident");
    expect(doc["x-kener-not-exposed"]).toContain("createNewApiKey");
  });
});

describe("summaryOf", () => {
  it("reads an action name as a sentence", () => {
    expect(summaryOf("getMonitoringDataPaginated")).toBe("Get monitoring data paginated");
  });
});
