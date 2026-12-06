import { describe, expect, it } from "vitest";
import {
  definedVariables,
  extractValue,
  parseJsonPath,
  referencedVariables,
  renderTemplate,
  stepsConfigError,
} from "./apiSteps.js";

const login = {
  name: "login",
  method: "POST",
  url: "https://auth.example.com/token",
  extract: [{ variable: "token", from: "json", path: "access_token" }],
};

describe("stepsConfigError", () => {
  it("lets a monitor without steps through", () => {
    expect(stepsConfigError({ url: "https://x" })).toBeNull();
    expect(stepsConfigError({ steps: null })).toBeNull();
    expect(stepsConfigError({ steps: [] })).toBeNull();
  });

  it("accepts a login followed by a use of its token", () => {
    const steps = [login, { name: "who", method: "GET", url: "https://x/{{token}}" }];
    expect(stepsConfigError({ steps })).toBeNull();
  });

  it("refuses more than five steps", () => {
    const steps = Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, method: "GET", url: "https://x" }));
    expect(stepsConfigError({ steps })).toBe("at most 5 steps");
  });

  it.each([
    ["a missing name", { ...login, name: " " }, "Step 1 needs a name"],
    ["a missing URL", { ...login, url: "" }, "Step 1 needs a URL"],
    ["an unknown method", { ...login, method: "FETCH" }, "Step 1 has an unknown method"],
    ["a silly timeout", { ...login, timeout: 5 }, "Step 1 timeout must be between 100 and 120000 milliseconds"],
    [
      "a bad variable name",
      { ...login, extract: [{ variable: "1x", from: "status" }] },
      "Step 1 has an extraction without a valid variable name (letters, digits and underscore)",
    ],
    ["a missing path", { ...login, extract: [{ variable: "x", from: "json" }] }, "Step 1 needs a path for {{x}}"],
    [
      "a pattern that does not compile",
      { ...login, extract: [{ variable: "x", from: "regex", path: "(" }] },
      "Step 1 has an invalid pattern for {{x}}",
    ],
    [
      "an unknown source",
      { ...login, extract: [{ variable: "x", from: "cookie", path: "a" }] },
      "Step 1 extracts {{x}} from an unknown source",
    ],
  ])("refuses %s", (_name, step, message) => {
    expect(stepsConfigError({ steps: [step] })).toBe(message);
  });

  it("refuses a step that uses a variable no earlier step extracts", () => {
    const steps = [{ name: "a", method: "GET", url: "https://x/{{token}}" }, login];
    expect(stepsConfigError({ steps })).toBe("Step 1 uses {{token}}, which no earlier step extracts");
  });

  it("refuses a variable extracted twice", () => {
    const steps = [login, { ...login, name: "again" }];
    expect(stepsConfigError({ steps })).toBe("Step 2 extracts {{token}} a second time");
  });
});

describe("variables", () => {
  it("finds every reference, spaces allowed", () => {
    expect(referencedVariables("a {{ x }} b {{y}} {{ 1z }}")).toEqual(["x", "y"]);
    expect(referencedVariables(undefined)).toEqual([]);
  });

  it("lists what the steps define", () => {
    expect([...definedVariables([login as never])]).toEqual(["token"]);
  });

  it("renders only the names the flow defines", () => {
    const known = new Set(["token"]);
    expect(renderTemplate('{"q":"{{other}}","t":"{{ token }}"}', { token: "abc" }, known)).toBe(
      '{"q":"{{other}}","t":"abc"}',
    );
  });

  it("runs the literal hook on the text between variables and never on a value", () => {
    const out = renderTemplate("$KEY-{{token}}-$KEY", { token: "$KEY" }, new Set(["token"]), (part) =>
      part.replaceAll("$KEY", "secret"),
    );
    expect(out).toBe("secret-$KEY-secret");
  });
});

describe("extractValue", () => {
  const response = {
    status: 201,
    headers: { "Content-Type": "application/json", "Set-Cookie": ["a=1", "b=2"] },
    body: JSON.stringify({ access_token: "tok", data: { items: [{ id: 7 }, { id: 8 }] }, nothing: null }),
  };
  const get = (from: "json" | "header" | "regex" | "status", path?: string) =>
    extractValue({ variable: "v", from, path }, response);

  it("reads a json path, indexes included", () => {
    expect(get("json", "access_token")).toEqual({ ok: true, value: "tok" });
    expect(get("json", "data.items[1].id")).toEqual({ ok: true, value: "8" });
    expect(get("json", "$.data.items[0]")).toEqual({ ok: true, value: '{"id":7}' });
  });

  it("says why a json path found nothing", () => {
    expect(get("json", "missing")).toEqual({ ok: false, reason: "not found" });
    expect(get("json", "nothing")).toEqual({ ok: false, reason: "not found" });
    expect(get("json", "access_token.x.y")).toEqual({ ok: false, reason: "path not found" });
    expect(extractValue({ variable: "v", from: "json", path: "a" }, { ...response, body: "<html>" })).toEqual({
      ok: false,
      reason: "response is not JSON",
    });
  });

  it("reads a header by any casing and the first of several", () => {
    expect(get("header", "content-type")).toEqual({ ok: true, value: "application/json" });
    expect(get("header", "set-cookie")).toEqual({ ok: true, value: "a=1" });
    expect(get("header", "x-none")).toEqual({ ok: false, reason: "header not found" });
  });

  it("reads the first group of a pattern, else the whole match", () => {
    expect(get("regex", '"access_token":"(\\w+)"')).toEqual({ ok: true, value: "tok" });
    expect(get("regex", "tok")).toEqual({ ok: true, value: "tok" });
    expect(get("regex", "nope")).toEqual({ ok: false, reason: "pattern did not match" });
  });

  it("reads the status", () => {
    expect(get("status")).toEqual({ ok: true, value: "201" });
  });

  it("refuses a value over the cap", () => {
    const big = { ...response, body: JSON.stringify({ a: "x".repeat(9000) }) };
    expect(extractValue({ variable: "v", from: "json", path: "a" }, big)).toEqual({
      ok: false,
      reason: "longer than 8192 characters",
    });
  });
});

describe("parseJsonPath", () => {
  it("splits dots, indexes and quoted keys", () => {
    expect(parseJsonPath('a.b[0]["c d"]')).toEqual(["a", "b", 0, "c d"]);
  });

  it("refuses what is not a path", () => {
    expect(parseJsonPath("")).toBeNull();
    expect(parseJsonPath("a..b")).toBeNull();
    expect(parseJsonPath("a[")).toBeNull();
  });
});
