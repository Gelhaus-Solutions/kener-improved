import { describe, expect, it } from "vitest";
import { envProxyApplies, protocolConfigError, resolveApiProtocol } from "./apiProtocol";

const pem = (label: string, body: string) => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;
const PEM_KEY = pem("PRIVATE KEY", "MIIB");
const PEM_CERT = pem("CERTIFICATE", "MIIC");
const secrets = [
  { find: "$CLIENT_CERT", replace: PEM_CERT },
  { find: "$CLIENT_KEY", replace: PEM_KEY.replace(/\n/g, "\\n") },
  { find: "$EMPTY", replace: "" },
];

describe("protocolConfigError", () => {
  it("accepts nothing set, references and a pinned version", () => {
    expect(protocolConfigError({})).toBeNull();
    expect(protocolConfigError({ http_version: "1.1" })).toBeNull();
    expect(
      protocolConfigError({
        http_version: "2",
        tls_min_version: "TLSv1.3",
        tls_max_version: "TLSv1.3",
        client_cert: "$CLIENT_CERT",
        client_key: "$CLIENT_KEY",
      }),
    ).toBeNull();
  });

  it("names what is wrong", () => {
    expect(protocolConfigError({ http_version: "3" } as never)).toMatch(/^http_version/);
    expect(protocolConfigError({ tls_max_version: "TLSv1" } as never)).toMatch(/^tls_max_version/);
    expect(protocolConfigError({ tls_min_version: "TLSv1.3", tls_max_version: "TLSv1.2" })).toMatch(/above/);
    expect(protocolConfigError({ client_key: "$CLIENT_KEY" })).toMatch(/go together/);
    expect(protocolConfigError({ client_cert: "$CLIENT_CERT", client_key: PEM_KEY })).toMatch(/^client_key/);
    expect(protocolConfigError({ http_version: "2", proxy: "http://proxy:3128" })).toMatch(/proxy/);
  });

  it("accepts a resolved PEM only at check time", () => {
    const resolved = { client_cert: PEM_CERT, client_key: PEM_KEY };
    expect(protocolConfigError(resolved)).toMatch(/^client_cert/);
    expect(protocolConfigError(resolved, true)).toBeNull();
  });
});

describe("resolveApiProtocol", () => {
  const url = "https://api.example.com/health";

  it("defaults to HTTP/1.1 with no TLS overrides", () => {
    expect(resolveApiProtocol({}, url, [], false)).toEqual({ httpVersion: 1, tls: {} });
  });

  it("resolves the certificate references and turns escaped newlines into newlines", () => {
    const protocol = resolveApiProtocol(
      { http_version: "2", tls_min_version: "TLSv1.2", client_cert: "$CLIENT_CERT", client_key: "$CLIENT_KEY" },
      url,
      secrets,
      false,
    );
    expect(protocol).toEqual({ httpVersion: 2, tls: { minVersion: "TLSv1.2", cert: PEM_CERT, key: PEM_KEY } });
  });

  it("takes a PEM that arrived resolved, as on a probe", () => {
    const protocol = resolveApiProtocol({ client_cert: PEM_CERT, client_key: PEM_KEY }, url, [], false);
    expect(protocol).toMatchObject({ tls: { cert: PEM_CERT, key: PEM_KEY } });
  });

  it("refuses an unset reference, a client certificate over http and HTTP/2 behind an environment proxy", () => {
    expect(resolveApiProtocol({ client_cert: "$CLIENT_CERT", client_key: "$MISSING" }, url, secrets, false)).toEqual({
      error: "client_key names $MISSING, which is not set",
    });
    expect(resolveApiProtocol({ client_cert: "$EMPTY", client_key: "$CLIENT_KEY" }, url, secrets, false)).toEqual({
      error: "client_cert names $EMPTY, which is not set",
    });
    expect(
      resolveApiProtocol(
        { client_cert: "$CLIENT_CERT", client_key: "$CLIENT_KEY" },
        "http://api.internal",
        secrets,
        false,
      ),
    ).toEqual({ error: "A client certificate needs an https:// URL" });
    expect(resolveApiProtocol({ http_version: "2" }, url, [], true)).toMatchObject({ error: expect.any(String) });
    expect(resolveApiProtocol({ http_version: "1.1" }, url, [], true)).toEqual({ httpVersion: 1, tls: {} });
  });
});

describe("envProxyApplies", () => {
  it("follows HTTPS_PROXY, HTTP_PROXY and NO_PROXY", () => {
    const env = { HTTPS_PROXY: "http://proxy:3128", NO_PROXY: "internal.example, .corp,localhost:8080" };
    expect(envProxyApplies("https://api.example.com", env)).toBe(true);
    expect(envProxyApplies("https://internal.example/health", env)).toBe(false);
    expect(envProxyApplies("https://svc.corp/health", env)).toBe(false);
    expect(envProxyApplies("https://localhost/health", env)).toBe(false);
    expect(envProxyApplies("http://api.example.com", env)).toBe(false);
    expect(envProxyApplies("http://api.example.com", { HTTP_PROXY: "http://proxy:3128" })).toBe(true);
    expect(envProxyApplies("https://api.example.com", { HTTP_PROXY: "http://p:1", NO_PROXY: "*" })).toBe(false);
    expect(envProxyApplies("https://api.example.com", {})).toBe(false);
  });
});
