/**
 * OpenID Connect controller.
 *
 * Handles OIDC discovery, authorization URL generation, token exchange,
 * user provisioning, and group-to-role synchronization.
 */

import * as client from "openid-client";
import { GenerateRandomHexString } from "../tool.js";
import db from "$lib/server/db/db";
import { currentOrgIdOrDefault, getOrgContext, runAcrossOrgs } from "$lib/server/db/orgContext";
import { roleIdFor } from "../db/provisionOrg.js";
import { CookieConfig } from "./commonController.js";
import { CreateSession } from "./sessionController.js";
import type { OidcSettings } from "$lib/types/site.js";
import type { UserRecordPublic } from "../types/db.js";
import { GetSiteDataByKey } from "./siteDataController.js";
import { openOrPlain } from "../crypto/secretBox.js";
import GC from "../../global-constants.js";

/**
 * Login failure with a stable code. The callback redirects with the code only;
 * the signin page maps codes to messages server-side, so no free text (or email
 * address) ever travels through the oidc_error URL parameter.
 */
export class OidcLoginError extends Error {
  constructor(
    public code: "not_provisioned" | "email_conflict",
    message: string,
  ) {
    super(message);
    this.name = "OidcLoginError";
  }
}

// The discovered configuration per provider, so each org's provider is looked
// up once rather than on every sign-in. Keyed by issuer, client and secret, so a
// changed setting is a new entry; ClearOidcConfigCache empties it on every save.
const configCache = new Map<string, client.Configuration>();

/**
 * Read the current OIDC settings from the database.
 * Returns null if OIDC is not configured or not enabled.
 */
/**
 * The `secretBox` purpose the OIDC client secret is encrypted under.
 *
 * Distinct from the webhook purpose, so a ciphertext moved between the two
 * columns decrypts under neither.
 */
export const OIDC_SECRET_PURPOSE = "oidc-client-secret";

/**
 * The OIDC settings, with the client secret decrypted.
 *
 * The secret used to be stored in `site_data` as plaintext and merely masked on
 * read, which meant anyone who could see the database - a backup, a read
 * replica, a support dump - had the credential. It is encrypted at rest now.
 * `openOrPlain` returns a value written before that change unchanged, so an
 * instance keeps working between deploying this and the migration rewriting the
 * row.
 */
export async function GetOidcSettings(): Promise<OidcSettings | null> {
  const raw = await GetSiteDataByKey("oidcSettings");
  if (!raw) return null;

  try {
    const settings: OidcSettings = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!settings.enabled) return null;
    if (settings.client_secret) {
      settings.client_secret = openOrPlain(settings.client_secret, OIDC_SECRET_PURPOSE);
    }
    return settings;
  } catch {
    return null;
  }
}

/**
 * Run OIDC discovery for the given settings.
 * openid-client enforces HTTPS; an http:// issuer is only allowed in development.
 */
async function discover(settings: OidcSettings): Promise<client.Configuration> {
  const issuer = new URL(settings.issuer_url);
  const options: client.DiscoveryRequestOptions =
    issuer.protocol === "http:" && process.env.NODE_ENV === "development"
      ? { execute: [client.allowInsecureRequests] }
      : {};
  return await client.discovery(issuer, settings.client_id, settings.client_secret, undefined, options);
}

/**
 * Get or create the openid-client Configuration via OIDC Discovery.
 * The result is cached until issuer URL, client ID or client secret change.
 */
async function getOidcConfig(settings: OidcSettings): Promise<client.Configuration> {
  const cacheKey = `${settings.issuer_url}|${settings.client_id}|${settings.client_secret}`;
  const cached = configCache.get(cacheKey);
  if (cached) return cached;

  const config = await discover(settings);
  configCache.set(cacheKey, config);
  return config;
}

/**
 * Clear the cached OIDC configuration. Called when settings change.
 */
export function ClearOidcConfigCache(): void {
  configCache.clear();
}

/**
 * An issuer as stored and compared: without a trailing slash.
 *
 * Providers differ on whether their issuer ends in one, and an operator may type
 * it either way; the same provider must not become two.
 */
export function NormaliseIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "");
}

/**
 * Build the authorization redirect URL and return it along with
 * state and nonce values that must be stored in cookies for
 * verification during the callback.
 */
export async function BuildAuthorizationUrl(
  settings: OidcSettings,
  callbackUrl: string,
): Promise<{ url: string; state: string; nonce: string; codeVerifier: string }> {
  const config = await getOidcConfig(settings);

  const state = GenerateRandomHexString();
  const nonce = GenerateRandomHexString();
  const codeVerifier = client.randomPKCECodeVerifier();
  const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);

  const parameters: Record<string, string> = {
    redirect_uri: callbackUrl,
    scope: settings.scopes || "openid profile email",
    state: state,
    nonce: nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  };

  const url = client.buildAuthorizationUrl(config, parameters);

  return {
    url: url.href,
    state,
    nonce,
    codeVerifier,
  };
}

/**
 * Exchange the authorization code for tokens and extract user information.
 */
export async function HandleCallback(
  settings: OidcSettings,
  currentUrl: URL,
  expectedState: string,
  expectedNonce: string,
  codeVerifier: string,
): Promise<{
  issuer: string;
  sub: string;
  email: string;
  name: string;
  groups: string[];
  mfaAsserted: boolean;
}> {
  const config = await getOidcConfig(settings);

  const tokens = await client.authorizationCodeGrant(config, currentUrl, {
    pkceCodeVerifier: codeVerifier,
    expectedState: expectedState,
    expectedNonce: expectedNonce,
  });

  const claims = tokens.claims();
  if (!claims) {
    throw new Error("No claims in token response");
  }

  const sub = claims.sub;
  if (!sub) {
    throw new Error("No subject (sub) claim in token");
  }

  let email = claims.email as string | undefined;
  let name = (claims.name as string | undefined) || (claims.preferred_username as string | undefined) || "";

  const groupsClaim = settings.groups_claim || "groups";
  let groups = parseGroups(claims[groupsClaim]);

  if (!email && !tokens.access_token) {
    throw new Error("No email in ID token and no access_token available for userinfo lookup");
  }

  // Fall back to the userinfo endpoint when the ID token lacks the email or
  // the groups claim entirely (some providers only expose groups there).
  if ((!email || claims[groupsClaim] === undefined) && tokens.access_token) {
    try {
      const userinfo = await client.fetchUserInfo(config, tokens.access_token, sub);
      email = email || (userinfo.email as string | undefined);
      if (!name) {
        name = (userinfo.name as string | undefined) || (userinfo.preferred_username as string | undefined) || "";
      }
      if (groups.length === 0) {
        groups = parseGroups(userinfo[groupsClaim]);
      }
    } catch (e) {
      if (!email) throw e; // userinfo was required for the email
      console.warn("OIDC: userinfo lookup for groups failed:", e instanceof Error ? e.message : e);
    }
  }

  if (!email) {
    throw new Error("No email claim found in token or userinfo response");
  }

  return {
    // From the verified ID token, which openid-client has already checked
    // against the discovered issuer.
    issuer: NormaliseIssuer(String(claims.iss)),
    sub,
    email: email.toLowerCase().trim(),
    name: name.trim() || email,
    groups,
    // Whether the provider says a second factor was actually used for this
    // login. Recorded on the session so an SSO user under a strict policy is
    // credited for the factor they already cleared, instead of being asked for
    // a second, Kener-managed one on top.
    mfaAsserted: assertsMfa(claims),
  };
}

/**
 * Whether an ID token claims multi-factor authentication took place.
 *
 * Two standard claims say so and providers disagree about which they emit, so
 * both are read:
 *
 *   `amr` - the methods used. `mfa` is the explicit one; `otp`, `hwk` and
 *           `swk` name second factors directly and are treated as equivalent,
 *           because a provider that reports "otp" without also reporting "mfa"
 *           is describing the same event.
 *   `acr` - a context class. There is no universal vocabulary here, so this
 *           only matches the widely used `...loa-2`/`loa-3` and `mfa` forms.
 *
 * A false answer is safe: it means the user is treated as not having asserted a
 * factor, which under the default `local_only` policy changes nothing at all.
 */
function assertsMfa(claims: Record<string, unknown>): boolean {
  const amr = claims.amr;
  if (Array.isArray(amr)) {
    const methods = amr.map((m) => String(m).toLowerCase());
    if (methods.some((m) => m === "mfa" || m === "otp" || m === "hwk" || m === "swk")) return true;
  }
  const acr = typeof claims.acr === "string" ? claims.acr.toLowerCase() : "";
  return acr.includes("mfa") || acr.endsWith("loa-2") || acr.endsWith("loa-3");
}

/**
 * Normalize a groups claim value: providers send an array, a single string, or nothing.
 */
function parseGroups(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((g) => String(g));
  if (typeof raw === "string") return [raw];
  return [];
}

/**
 * The role a sign-in gets in this org when no group mapping matches: the
 * configured default if it is one of this org's roles, else this org's member.
 *
 * Role ids are per org (`o3_member`), and the shipped default is the bare
 * `member`, which is the default org's role.
 */
export async function OidcDefaultRoleId(configured?: string): Promise<string> {
  if (configured && (await db.getRoleById(configured))) return configured;
  return roleIdFor(currentOrgIdOrDefault(), "member");
}

/**
 * Find or create a user based on OIDC authentication, then synchronize
 * their roles based on group mappings.
 */
export async function FindOrCreateOidcUser(
  settings: OidcSettings,
  oidcData: {
    issuer: string;
    sub: string;
    email: string;
    name: string;
    groups: string[];
  },
): Promise<UserRecordPublic> {
  let user = await db.getUserByOidcSubject(oidcData.issuer, oidcData.sub);

  if (!user) {
    if (!settings.auto_create_users) {
      throw new OidcLoginError(
        "not_provisioned",
        `OIDC user ${oidcData.sub} is not provisioned and auto-create is off`,
      );
    }

    const existingByEmail = await db.getUserByEmail(oidcData.email);
    if (existingByEmail) {
      throw new OidcLoginError(
        "email_conflict",
        `OIDC login for sub ${oidcData.sub} matches an existing local account`,
      );
    }

    const mappedRoleIds = await db.getOidcRoleIdsForGroups(oidcData.groups);
    const roleIds = mappedRoleIds.length > 0 ? mappedRoleIds : [await OidcDefaultRoleId(settings.default_role_id)];

    await db.insertUser({
      email: oidcData.email,
      name: oidcData.name,
      password_hash: "",
      role_ids: roleIds,
      auth_provider: GC.AUTH_PROVIDER_OIDC,
      oidc_issuer: oidcData.issuer,
      oidc_sub: oidcData.sub,
      is_active: 1,
      is_verified: 1,
    });

    user = await db.getUserByOidcSubject(oidcData.issuer, oidcData.sub);
    if (!user) {
      throw new Error("Failed to create OIDC user");
    }

    return user;
  }

  // An account this provider knows, signing in to an org it is not a member of
  // yet: the same person reaching a second org that trusts the same provider.
  // Joining follows that org's own auto-create switch, as a new account would.
  await JoinThisOrg(user.id, settings);

  // Sync roles and update profile data from the IdP.
  // Never move an email that another account already owns (no account merging).
  await SyncOidcUserRoles(user.id, oidcData.groups, settings);
  const emailOwner = await db.getUserByEmail(oidcData.email);
  const emailTaken = !!emailOwner && emailOwner.id !== user.id;
  if (emailTaken) {
    console.warn(
      `OIDC: IdP email for user ${user.id} is already owned by user ${emailOwner.id}; keeping the existing email`,
    );
  }
  await db.updateUserProfile(user.id, {
    name: oidcData.name,
    ...(emailTaken ? {} : { email: oidcData.email }),
  });

  user = await db.getUserByOidcSubject(oidcData.issuer, oidcData.sub);
  if (!user) {
    throw new Error("User disappeared during role sync");
  }

  return user;
}

/** Make an existing account a member of the org this sign-in is for, if that org allows it. */
async function JoinThisOrg(userId: number, settings: OidcSettings): Promise<void> {
  const orgId = getOrgContext()?.orgId ?? null;
  if (orgId === null) return;
  if (await runAcrossOrgs(() => db.isOrgMember(orgId, userId))) return;
  if (!settings.auto_create_users) {
    throw new OidcLoginError(
      "not_provisioned",
      `OIDC user ${userId} is not a member of org ${orgId} and auto-create is off`,
    );
  }
  await runAcrossOrgs(() => db.addOrgMember(orgId, userId, false));
}

/**
 * Synchronize a user's roles based on their current OIDC groups.
 * Manually assigned roles (not from any OIDC mapping) are preserved. Another
 * org's role held here is not one of them: it is dropped.
 */
async function SyncOidcUserRoles(userId: number, oidcGroups: string[], settings: OidcSettings): Promise<void> {
  const allMappings = await db.getAllOidcGroupRoleMappings();
  const allMappedRoleIds = new Set(allMappings.map((m) => m.role_id));

  // The default role is also OIDC-managed (used as fallback)
  const defaultRoleId = settings.default_role_id ? await OidcDefaultRoleId(settings.default_role_id) : null;
  if (defaultRoleId) {
    allMappedRoleIds.add(defaultRoleId);
  }

  const currentRoleIds = await db.getUserRoleIds(userId);
  const orgRoleIds = new Set((await db.getAllRoles()).map((r) => r.id));
  const ownRoleIds = currentRoleIds.filter((rid) => orgRoleIds.has(rid));

  // Keep roles that were NOT assigned via OIDC (mapping or default)
  const manualRoles = ownRoleIds.filter((rid) => !allMappedRoleIds.has(rid));

  const newOidcRoleIds = await db.getOidcRoleIdsForGroups(oidcGroups);

  let effectiveOidcRoles = newOidcRoleIds;
  if (effectiveOidcRoles.length === 0) {
    if (defaultRoleId) {
      effectiveOidcRoles = [defaultRoleId];
    } else if (ownRoleIds.length < currentRoleIds.length) {
      effectiveOidcRoles = [await OidcDefaultRoleId()];
    }
  }

  const finalRoleIds = [...new Set([...manualRoles, ...effectiveOidcRoles])];

  const currentSorted = [...currentRoleIds].sort().join(",");
  const newSorted = [...finalRoleIds].sort().join(",");

  if (currentSorted !== newSorted) {
    await db.updateUserRoles(userId, finalRoleIds);
  }
}

/**
 * Generate a JWT token and cookie configuration for an OIDC user.
 */
/**
 * Mints a session for a user who authenticated at the identity provider.
 *
 * The single chokepoint for OIDC sign-in, which is why A2 can set `mfa_level`
 * from the ID token's `amr`/`acr` in exactly one place later.
 */
export async function GenerateOidcSession(
  user: UserRecordPublic,
  context: { ip?: string | null; userAgent?: string | null; mfaLevel?: string } = {},
): Promise<{
  token: string;
  cookieConfig: ReturnType<typeof CookieConfig>;
}> {
  const { token, cookieConfig } = await CreateSession({
    userId: user.id,
    ip: context.ip ?? null,
    userAgent: context.userAgent ?? null,
    mfaLevel: context.mfaLevel,
  });
  return { token, cookieConfig };
}

/**
 * Test the OIDC configuration by performing a discovery request.
 */
export async function TestOidcConnection(settings: OidcSettings): Promise<{
  success: boolean;
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  userinfoEndpoint?: string;
  error?: string;
}> {
  try {
    // Build a local configuration for testing only — do not touch
    // the shared cache, as these may be unsaved settings.
    const testConfig = await discover(settings);
    const serverMetadata = testConfig.serverMetadata();

    return {
      success: true,
      issuer: serverMetadata.issuer,
      authorizationEndpoint: serverMetadata.authorization_endpoint,
      tokenEndpoint: serverMetadata.token_endpoint,
      userinfoEndpoint: serverMetadata.userinfo_endpoint,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      success: false,
      error: `OIDC Discovery failed: ${message}`,
    };
  }
}
