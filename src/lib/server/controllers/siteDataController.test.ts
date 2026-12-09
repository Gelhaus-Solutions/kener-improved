import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => ({
  db: { getSiteDataByKey: vi.fn(), insertOrUpdateSiteData: vi.fn() },
}));
vi.mock("../db/db.js", () => ({ default: db }));

import {
  HasRequiredEnv,
  InsertKeyValue,
  InstanceSettingRefusedError,
  MaskSiteDataSecret,
} from "./siteDataController.js";
import { open } from "../crypto/secretBox.js";
import { OIDC_SECRET_PURPOSE } from "./oidcController.js";

/** The fork stores the OIDC client secret sealed; these compare what it opens to. */
const opened = (value: Record<string, unknown>) =>
  typeof value.client_secret === "string" && value.client_secret !== ""
    ? { ...value, client_secret: open(value.client_secret, OIDC_SECRET_PURPOSE) }
    : value;

describe("HasRequiredEnv", () => {
  it("treats an empty KENER_SECRET_KEY as missing", () => {
    vi.stubEnv("ORIGIN", "http://localhost:3000");
    vi.stubEnv("REDIS_URL", "redis://localhost:6379");
    vi.stubEnv("KENER_SECRET_KEY", "");

    expect(HasRequiredEnv()).toBe(false);

    vi.stubEnv("KENER_SECRET_KEY", "a-real-secret");
    expect(HasRequiredEnv()).toBe(true);
    vi.unstubAllEnvs();
  });
});

const captcha = (secret?: string) => ({
  isEnabled: true,
  requirements: { "Site Key": "site-key", ...(secret === undefined ? {} : { "Secret Key": secret }) },
});

describe("MaskSiteDataSecret", () => {
  it("masks the OIDC client secret", () => {
    expect(MaskSiteDataSecret("oidcSettings", { client_id: "id", client_secret: "super-secret" })).toEqual({
      client_id: "id",
      client_secret: "********cret",
    });
  });

  it("masks the captcha secret key and keeps the site key", () => {
    expect(MaskSiteDataSecret("captcha.turnstile", captcha("0x4AAAsecret"))).toEqual(captcha("********cret"));
  });

  it("leaves other keys and empty secrets unchanged", () => {
    expect(MaskSiteDataSecret("siteName", "Kener")).toBe("Kener");
    expect(MaskSiteDataSecret("oidcSettings", { client_secret: "" })).toEqual({ client_secret: "" });
  });
});

describe("InsertKeyValue", () => {
  const stored = (key: string, value: unknown) =>
    db.getSiteDataByKey.mockResolvedValue({ key, value: JSON.stringify(value), data_type: "object" });
  const written = () => JSON.parse(db.insertOrUpdateSiteData.mock.calls[0][1]);

  beforeEach(() => {
    db.getSiteDataByKey.mockReset();
    db.insertOrUpdateSiteData.mockReset();
  });

  // KENER-33: an instance-scoped key decides for every org, so the writer itself
  // refuses one unless the caller says the instance superadmin is behind it.
  it.each([
    ["mfaPolicy", "none"],
    ["auditRetentionDays", "1"],
    ["dataRetentionPolicy", JSON.stringify({ enabled: true, retentionDays: 7 })],
    ["eventBusConsumers", JSON.stringify({ subscribers: "off" })],
  ])("refuses the instance key %s without the instance administrator", async (key, value) => {
    await expect(InsertKeyValue(key, value)).rejects.toBeInstanceOf(InstanceSettingRefusedError);
    await expect(InsertKeyValue(key, value, { instanceAdmin: false })).rejects.toBeInstanceOf(
      InstanceSettingRefusedError,
    );
    expect(db.insertOrUpdateSiteData).not.toHaveBeenCalled();
  });

  it("writes an instance key for the instance administrator", async () => {
    await InsertKeyValue("mfaPolicy", "none", { instanceAdmin: true });
    expect(db.insertOrUpdateSiteData).toHaveBeenCalledWith("mfaPolicy", "none", "string");
  });

  it("keeps the stored secret when the masked secret comes back", async () => {
    stored("captcha.hcaptcha", captcha("real-secret"));
    const masked = MaskSiteDataSecret("captcha.hcaptcha", captcha("real-secret"));
    await InsertKeyValue("captcha.hcaptcha", JSON.stringify(masked));
    expect(written()).toEqual(captcha("real-secret"));
  });

  it("keeps the stored secret when a form loaded before a rotation sends the old mask", async () => {
    const oldMask = MaskSiteDataSecret("captcha.hcaptcha", captcha("old-secret"));
    stored("captcha.hcaptcha", captcha("rotated-secret"));
    await InsertKeyValue("captcha.hcaptcha", JSON.stringify(oldMask));
    expect(written()).toEqual(captcha("rotated-secret"));
  });

  it("keeps the stored OIDC secret when the save leaves it out", async () => {
    stored("oidcSettings", { client_id: "id", client_secret: "real-secret" });
    await InsertKeyValue("oidcSettings", JSON.stringify({ client_id: "new-id" }));
    expect(opened(written())).toEqual({ client_id: "new-id", client_secret: "real-secret" });
  });

  it.each([
    ["captcha.turnstile", undefined, captcha("********cret"), captcha("")],
    ["oidcSettings", { client_secret: "" }, { client_secret: "********cret" }, { client_secret: "" }],
  ])("stores an empty %s secret, not the mask, when no secret is stored", async (key, row, sent, saved) => {
    if (row) stored(key, row);
    await InsertKeyValue(key, JSON.stringify(sent));
    expect(written()).toEqual(saved);
  });

  it("saves a new secret, or no secret field, when no secret is stored", async () => {
    await InsertKeyValue("captcha.turnstile", JSON.stringify(captcha("new-secret")));
    await InsertKeyValue("captcha.turnstile", JSON.stringify(captcha()));
    expect(written()).toEqual(captcha("new-secret"));
    expect(JSON.parse(db.insertOrUpdateSiteData.mock.calls[1][1])).toEqual(captcha());
  });

  it("saves a new secret and clears on an empty string", async () => {
    stored("oidcSettings", { client_secret: "real-secret" });
    await InsertKeyValue("oidcSettings", JSON.stringify({ client_secret: "rotated" }));
    await InsertKeyValue("oidcSettings", JSON.stringify({ client_secret: "" }));
    expect(opened(written())).toEqual({ client_secret: "rotated" });
    expect(JSON.parse(db.insertOrUpdateSiteData.mock.calls[1][1])).toEqual({ client_secret: "" });
  });
});
