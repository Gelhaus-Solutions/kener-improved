import { fail, redirect } from "@sveltejs/kit";
import type { Actions, PageServerLoad } from "./$types";
import {
  GetUserByEmail,
  GetUsersCount,
  GetUserPasswordHashById,
  CreateFirstUser,
} from "$lib/server/controllers/userController";
<<<<<<< HEAD
import { VerifyPassword } from "$lib/server/controllers/commonController";
import { CreateSession, DefaultOrgForUser } from "$lib/server/controllers/sessionController";
import { runWithOrg } from "$lib/server/db/orgContext";
import db from "$lib/server/db/db";
import { RequiresMfa } from "$lib/server/controllers/mfaController";
import { IssueMfaChallenge } from "$lib/server/controllers/mfaChallenge";
=======
import { VerifyPassword, GenerateSessionToken, CookieConfig } from "$lib/server/controllers/commonController";
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
import { GetOidcSettings } from "$lib/server/controllers/oidcController";
import serverResolve from "$lib/server/resolver.js";
import signInReturnPath from "$lib/server/signInReturnPath";
import GC from "$lib/global-constants";
import { auditSignIn } from "$lib/server/audit/events";

// oidc_error carries a code, never free text; anything unknown gets the generic message.
const OIDC_ERROR_MESSAGES: Record<string, string> = {
  provider_error: "The identity provider returned an error. Please try again.",
  account_deactivated: "Your account has been deactivated. Please contact an administrator.",
  no_roles: "Your account has no active roles assigned. Please contact an administrator.",
  not_provisioned: "Your account is not provisioned in this system. Please contact an administrator.",
  email_conflict:
    "An account with this email already exists. OIDC and local accounts are kept separate. Please contact an administrator.",
  auth_failed: "Authentication failed. Please try again or contact an administrator.",
};

export const load: PageServerLoad = async ({ parent, url }) => {
  const parentData = await parent();

  if (!!parentData.loggedInUser && parentData.isSetupComplete) {
    throw redirect(302, signInReturnPath(url.searchParams));
  }

  const oidcSettings = await GetOidcSettings();
  const oidcErrorCode = url.searchParams.get("oidc_error");
  const oidcError = oidcErrorCode ? (OIDC_ERROR_MESSAGES[oidcErrorCode] ?? OIDC_ERROR_MESSAGES.auth_failed) : null;
  const forceLocalLogin = process.env.KENER_FORCE_LOCAL_LOGIN === "true";

  return {
    ...parentData,
    oidc: oidcSettings
      ? {
          enabled: true,
          providerName: oidcSettings.provider_name || "SSO",
          allowLocalLogin: oidcSettings.allow_local_login || forceLocalLogin,
        }
      : {
          enabled: false,
          providerName: "",
          allowLocalLogin: true,
        },
    oidcError,
    returnPath: signInReturnPath(url.searchParams),
  };
};

/**
 * `event.getClientAddress()` throws when the adapter cannot resolve an address.
 * A diagnostic column on a session row is never worth failing a login over.
 */
function safeClientAddress(event: { getClientAddress: () => string }): string | null {
  try {
    return event.getClientAddress();
  } catch {
    return null;
  }
}

export const actions: Actions = {
<<<<<<< HEAD
  login: async (event) => {
    const { request, cookies } = event;
=======
  login: async ({ request, cookies, url }) => {
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
    const oidcSettings = await GetOidcSettings();

    // Every rejection below goes through here, so adding a new one cannot
    // accidentally skip the audit trail. `reason` is a stable code rather than
    // the user-facing copy, so the log stays greppable when the wording changes.
    const deny = (status: number, error: string, reason: string, email: string, userId?: number) => {
      auditSignIn(event, { outcome: "denied", email, userId, reason, statusCode: status });
      return fail(status, { error, values: { email } });
    };

    const formData = await request.formData();
    const email = String(formData.get("email") ?? "").trim();
    const password = String(formData.get("password") ?? "");

    if (!email || !password) {
      return deny(400, "Email and password are required", "missing_credentials", email);
    }

    const userCount = await GetUsersCount();
    if (!userCount || Number(userCount.count) === 0) {
      return deny(400, GC.ERROR_NO_SETUP, "setup_incomplete", email);
    }

    // Local login can be enabled by setting Env-Variable "KENER_FORCE_LOCAL_LOGIN" == "true".
    // This prevents lockout when the IdP is misconfigured or unreachable.
    // Checked before the user lookup so the response does not reveal whether the email exists.
    const forceLocalLogin = process.env.KENER_FORCE_LOCAL_LOGIN === "true";
    if (oidcSettings && !oidcSettings.allow_local_login && !forceLocalLogin) {
      return deny(403, "Local login is disabled. Please use SSO.", "local_login_disabled", email);
    }

    const userDB = await GetUserByEmail(email);
    if (!userDB) {
      return deny(401, "User does not exist", "unknown_user", email);
    }
    if (userDB.auth_provider === GC.AUTH_PROVIDER_OIDC) {
      return deny(
        403,
        "This account uses SSO authentication. Please use the SSO login button.",
        "oidc_account",
        email,
        userDB.id,
      );
    }

    const passwordStored = await GetUserPasswordHashById(userDB.id);
    if (!passwordStored || !passwordStored.password_hash) {
      return deny(401, "Invalid password or Email", "no_password_set", email, userDB.id);
    }

    const isMatch = await VerifyPassword(password, passwordStored.password_hash);
    if (!isMatch) {
      return deny(401, "Invalid password or Email", "bad_password", email, userDB.id);
    }

    if (!userDB.is_active) {
      return deny(
        403,
        "Your account has been deactivated. Please contact an administrator.",
        "account_deactivated",
        email,
        userDB.id,
      );
    }

    // I3d: roles are per-org, so this has to ask the question in the org the
    // session is about to land in.
    //
    // `userDB.role_ids` was resolved while the request was still in the
    // *host-derived* org - the default one, for every install with no custom
    // domain - and a user who belongs only to a second org has no roles there.
    // Checking that value would have locked every such user out of their own
    // tenant with "no active roles assigned", which is both wrong and impossible
    // to diagnose from the message.
    const signInOrgId = await DefaultOrgForUser(userDB.id);
    const roleIds = await runWithOrg(signInOrgId, () => db.getUserRoleIds(userDB.id));

    if (roleIds.length === 0) {
      return deny(
        403,
        "Your account has no active roles assigned. Please contact an administrator.",
        "no_roles",
        email,
        userDB.id,
      );
    }

<<<<<<< HEAD
    // A correct password is not a sign-in when a second factor is enrolled. No
    // session is minted here: the user gets a five-minute challenge instead, and
    // only a valid code turns that into a session. Minting first and checking
    // after would make the factor optional for anyone holding the password.
    if (await RequiresMfa(userDB.id)) {
      auditSignIn(event, {
        outcome: "ok",
        email,
        userId: userDB.id,
        reason: "password_mfa_required",
        statusCode: 302,
      });
      IssueMfaChallenge(cookies, userDB.id);
      throw redirect(302, serverResolve("/account/mfa"));
    }

    auditSignIn(event, { outcome: "ok", email, userId: userDB.id, reason: "password", statusCode: 302 });

    // A revocable session row, not a year-long self-certifying copy of the user
    // record. See sessionController.ts.
    const { token, cookieConfig } = await CreateSession({
      // No explicit org: the user was just created in the current context, and
      // `CreateSession` resolves their only membership.
      userId: userDB.id,
      ip: safeClientAddress(event),
      userAgent: request.headers.get("user-agent"),
    });
=======
    const token = await GenerateSessionToken(userDB, passwordStored.password_hash, passwordStored.session_version);
    const cookieConfig = CookieConfig(url.protocol);
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
    cookies.set(cookieConfig.name, token, {
      path: cookieConfig.path,
      maxAge: cookieConfig.maxAge,
      httpOnly: cookieConfig.httpOnly,
      secure: cookieConfig.secure,
      sameSite: cookieConfig.sameSite,
    });

    throw redirect(302, signInReturnPath(url.searchParams));
  },
<<<<<<< HEAD
  signup: async (event) => {
    const { request, cookies } = event;
=======
  signup: async ({ request, cookies, url }) => {
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
    const formData = await request.formData();
    const name = String(formData.get("name") ?? "").trim();
    const email = String(formData.get("email") ?? "").trim();
    const password = String(formData.get("password") ?? "");

    if (!name || !email || !password) {
      return fail(400, { error: "Email, password, and name are required", values: { name, email } });
    }

    const userCount = await GetUsersCount();
    if (userCount && Number(userCount.count) !== 0) {
      return fail(400, {
        error: "Set up already done. Please login with the email and password you have set up.",
        values: { name, email },
      });
    }

    try {
      await CreateFirstUser({ email, name, password });
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : "An error occurred during signup";
      return fail(400, { error: errorMessage, values: { name, email } });
    }

    const userDB = await GetUserByEmail(email);
    const passwordStored = userDB && (await GetUserPasswordHashById(userDB.id));
    if (!userDB || !passwordStored) {
      return fail(500, { error: "Failed to create user", values: { name, email } });
    }

<<<<<<< HEAD
    // Same capture as the login path: the first session on a new instance is
    // still a session somebody may later need to recognise on their device list.
    const { token, cookieConfig } = await CreateSession({
      // No explicit org: the user was just created in the current context, and
      // `CreateSession` resolves their only membership.
      userId: userDB.id,
      ip: safeClientAddress(event),
      userAgent: request.headers.get("user-agent"),
    });
=======
    const token = await GenerateSessionToken(userDB, passwordStored.password_hash, passwordStored.session_version);
    const cookieConfig = CookieConfig(url.protocol);
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
    cookies.set(cookieConfig.name, token, {
      path: cookieConfig.path,
      maxAge: cookieConfig.maxAge,
      httpOnly: cookieConfig.httpOnly,
      secure: cookieConfig.secure,
      sameSite: cookieConfig.sameSite,
    });

    throw redirect(302, serverResolve("/manage/app/site-configurations"));
  },
};
