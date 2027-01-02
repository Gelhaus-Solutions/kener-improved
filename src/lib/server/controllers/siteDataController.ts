import db from "../db/db.js";
import { GetSiteDataCached, InvalidateSiteDataCache, InvalidateInstanceSiteDataCache } from "../cache/siteDataCache.js";
import { isInstanceScoped } from "./siteDataScope.js";
import { IsMaskedString, MaskString } from "../tool.js";
<<<<<<< HEAD
import { isSealed, sealIfPlain } from "../crypto/secretBox.js";
=======
import {
  LabelsFor,
  MaskOmittedSecrets,
  MaskStoredSecrets,
  RestoreStoredSecrets,
  SITE_DATA_LABELS,
} from "../storedSecrets.js";
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
import { siteDataKeys } from "./siteDataKeys.js";
import { ClearOidcConfigCache, OIDC_SECRET_PURPOSE } from "./oidcController.js";
import type { Cookies } from "@sveltejs/kit";
import type {
  DataRetentionPolicy,
  EventDisplaySettings,
  GlobalPageVisibilitySettings,
  PageOrderingSettings,
  SiteAnalyticsItem,
  SiteAnnouncement,
  SiteCategory,
  SiteFont,
  SiteHero,
  SiteHomeDataMaxDays,
  SiteI18nConfig,
  SiteMetaTag,
  SiteNavItem,
  SiteStatusColors,
  SiteSubMenuOptions,
  SiteDateTimeFormat,
  SiteSubscriptionsSettings,
  SitemapXMLConfig,
  GlobalMaintenanceNotificationSettings,
} from "../../types/site.js";

export interface SiteDataTransformed {
  title?: string;
  siteName?: string;
  siteURL: string;
  home?: string;
  logo?: string;
  favicon?: string;
  metaTags?: SiteMetaTag[];
  nav?: SiteNavItem[];
  hero?: SiteHero;
  footerHTML?: string;
  i18n: SiteI18nConfig;
  pattern?: string;
  analytics?: SiteAnalyticsItem[];
  theme?: string;
  themeToggle?: string;
  tzToggle?: string;
  barStyle: string;
  barRoundness?: string;
  barLayout?: string;
  summaryStyle?: string;
  colors: SiteStatusColors;
  colorsDark: SiteStatusColors;
  font: SiteFont;
  categories?: SiteCategory[];
  homeIncidentCount?: number | null;
  homeIncidentStartTimeWithin?: number;
  homeDataMaxDays?: SiteHomeDataMaxDays;
  kenerTheme?: string;
  subscriptionsSettings?: SiteSubscriptionsSettings;
  showSiteStatus?: string;
  monitorSort?: number[];

  subMenuOptions?: SiteSubMenuOptions;
  announcement?: SiteAnnouncement;
  dataRetentionPolicy?: DataRetentionPolicy;
  eventDisplaySettings?: EventDisplaySettings;
  socialPreviewImage?: string;
  customCSS?: string;
  globalPageVisibilitySettings?: GlobalPageVisibilitySettings;
  pageOrderingSettings?: PageOrderingSettings;
  dateAndTimeFormat?: SiteDateTimeFormat;
  metaSiteTitle?: string;
  metaSiteDescription?: string;
  sitemap?: SitemapXMLConfig;
  globalMaintenanceNotificationSettings?: GlobalMaintenanceNotificationSettings;
}

const siteDataLabels = (key: string) => LabelsFor(SITE_DATA_LABELS, key);

/** Returns a copy of a site-data value with its secrets masked, for any response that leaves the server. */
export function MaskSiteDataSecret(key: string, value: unknown): unknown {
<<<<<<< HEAD
  const path = secretPath(key);
  const secret = path && readPath(value, path);
  if (!path || typeof secret !== "string" || !secret) return value;
  // Fork: the OIDC client secret is stored encrypted, and masking a ciphertext
  // would show four characters that match nothing the operator typed.
  return writePath(value, path, isSealed(secret) ? "********" : MaskString(secret));
=======
  return MaskStoredSecrets(value, siteDataLabels(key), MaskString);
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
}

/**
 * Puts the stored secret back when a save sends any masked secret or leaves it out. An empty string clears it.
 * Throws StoredSecretError when the value's destination changed, for example the OIDC issuer_url.
 */
export function RestoreSiteDataSecret(key: string, value: unknown, stored: unknown): unknown {
  const labels = siteDataLabels(key);
  if (labels === "plain" || !value || typeof value !== "object" || Array.isArray(value)) return value;
  const sent = labels ? MaskOmittedSecrets(value as Record<string, unknown>, stored, labels) : value;
  return RestoreStoredSecrets(sent, stored, labels, labels, IsMaskedString);
}

function sealOidcClientSecret(value: string): string {
  const settings = JSON.parse(value) as Record<string, unknown>;
  const secret = settings.client_secret;
  if (typeof secret !== "string" || secret.length === 0) return value;
  return JSON.stringify({ ...settings, client_secret: sealIfPlain(secret, OIDC_SECRET_PURPOSE) });
}

export async function InsertKeyValue(key: string, value: string): Promise<number[]> {
  let f = siteDataKeys.find((k) => k.key === key);
  if (!f) {
    console.trace(`Invalid key: ${key}`);
    throw new Error(`Invalid key: ${key}`);
  }
  if (!f.isValid(value)) {
    console.trace(`Invalid value for key: ${key}`);
    throw new Error(`Invalid value for key: ${key}`);
  }
  if (siteDataLabels(key) !== "plain") {
    value = JSON.stringify(RestoreSiteDataSecret(key, JSON.parse(value), await GetSiteDataByKey(key)));
  }
  // Fork: the OIDC client secret is stored encrypted. Sealed here, where the
  // dashboard and `PATCH /api/v4/site/oidcSettings` both write, so neither can
  // store it in plain text.
  if (key === "oidcSettings") value = sealOidcClientSecret(value);
  const result = await db.insertOrUpdateSiteData(key, value, f.data_type);
  // Not the only writer: the v4 config API validates differently and calls
  // db.insertOrUpdateSiteData directly, so it invalidates for itself.
  //
  // I3g: an instance-scoped key was written into the instance layer, which every
  // org reads through the overlay. Invalidating only this org would leave every
  // other tenant serving the old value until the Redis TTL expired.
  if (isInstanceScoped(key)) await InvalidateInstanceSiteDataCache();
  else await InvalidateSiteDataCache();
  if (key === "oidcSettings") ClearOidcConfigCache();
  return result;
}

/** Reads and transforms every site_data row. Uncached; go through GetAllSiteData. */
async function LoadAllSiteData(): Promise<SiteDataTransformed> {
  let data = await db.getAllSiteData();
  //return all data as key value pairs, transform using data_type
  const transformedData: Record<string, unknown> = {};
  for (const d of data) {
    if (d.data_type === "object") {
      transformedData[d.key] = JSON.parse(d.value);
    } else {
      transformedData[d.key] = d.value;
    }
  }
  return transformedData as unknown as SiteDataTransformed;
}

export async function GetAllSiteData(): Promise<SiteDataTransformed> {
  return await GetSiteDataCached(LoadAllSiteData);
}

export const GetLocaleFromCookie = (site: SiteDataTransformed, cookies: Cookies): string => {
  let selectedLang = site.i18n?.defaultLocale || "en";
  const localLangCookie = cookies.get("localLang");
  if (!!localLangCookie && site.i18n?.locales?.find((l) => l.code === localLangCookie)) {
    selectedLang = localLangCookie;
  } else if (site.i18n?.defaultLocale && site.i18n?.locales?.length) {
    selectedLang = site.i18n.defaultLocale;
  }
  return selectedLang;
};

/**
 * Returns the site URL used for building absolute public URLs, without a trailing slash.
 * Prefers the configured siteURL and falls back to the ORIGIN env var; only absolute
 * http(s) values are returned. Returns an empty string when neither is usable, in which
 * case callers degrade to a relative path.
 */
export const GetSiteURL = async (): Promise<string> => {
  const siteURL = await GetSiteDataByKey("siteURL");
  for (const candidate of [siteURL, process.env.ORIGIN]) {
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate)) {
      return candidate.replace(/\/+$/, "");
    }
  }
  return "";
};

export const GetSiteLogoURL = async (siteURL: string, logo: string, base: string): Promise<string> => {
  if (logo.startsWith("http")) {
    return logo;
  }
  return siteURL + base + logo;
};

export async function GetAllAnalyticsData() {
  let data = await db.getAllSiteDataAnalytics();
  //return all data as key value pairs, transform using data_type
  let transformedData = [];
  for (const d of data) {
    transformedData.push({
      key: d.key,
      value: JSON.parse(d.value),
    });
  }
  return transformedData;
}
export async function GetAllCaptchaData() {
  let data = await db.getAllSiteDataByPrefix("captcha");
  //return all data as key value pairs, transform using data_type
  let transformedData = [];
  for (const d of data) {
    transformedData.push({
      key: d.key,
      value: JSON.parse(d.value),
    });
  }
  return transformedData;
}
export const GetSiteDataByKey = async (key: string): Promise<unknown> => {
  let data = await db.getSiteDataByKey(key);
  if (!data) {
    return null;
  }
  if (data.data_type == "object") {
    return JSON.parse(data.value);
  }
  return data.value;
};

/** Checks the env vars required for setup, without touching the database. */
// ORIGIN fixes one public origin. HOST_HEADER instead derives the origin from each request
// (adapter-node), so one instance can serve several domains. adapter-node ignores an empty HOST_HEADER.
export const HasRequiredEnv = (): boolean => {
  const hasOrigin = process.env.ORIGIN !== undefined || !!process.env.HOST_HEADER;
  return !!process.env.KENER_SECRET_KEY && hasOrigin && process.env.REDIS_URL !== undefined;
};

export const IsSetupComplete = async (): Promise<boolean> => {
  if (!HasRequiredEnv()) {
    return false;
  }
  // Goes through the cache rather than issuing a second full read of site_data;
  // one key per row, so a non-empty object means a non-empty table. Same check
  // GetLayoutServerData already does inline against the site data it fetched.
  const siteData = await GetAllSiteData();
  return Object.keys(siteData).length > 0;
};
