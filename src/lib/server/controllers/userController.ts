import db from "../db/db.js";
import type { PaginationInput } from "$lib/types/common";
<<<<<<< HEAD
import { GenerateToken, HashPassword, ValidatePassword, VerifyToken } from "./commonController.js";
import { ResolveSession, BumpUserEpoch, RevokeUserSessions } from "./sessionController.js";
=======
import { GenerateToken, HashPassword, PasswordTag, ValidatePassword, VerifyToken } from "./commonController.js";
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
import type { Cookies } from "@sveltejs/kit";
import type { UserRecordPublic, UserRecordDashboard, RoleRecord } from "../types/db.js";
import { GetAllSiteData } from "./controller.js";
import { siteDataToVariables } from "../notification/notification_utils.js";
import sendEmail from "../notification/email_notification.js";
import { GetGeneralEmailTemplateById } from "./generalTemplateController.js";
<<<<<<< HEAD
import { currentOrgIdOrDefault, runAcrossOrgs } from "../db/orgContext.js";
import { roleIdFor } from "../db/provisionOrg.js";
import { IsInstanceSuperadmin } from "./instanceController.js";
=======
import { permissions } from "../../allPerms.js";
import GC from "../../global-constants.js";
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174

export interface UserUpdateInput {
  userID: number;
  updateKey: string;
  updateValue: string;
}

interface ManualUserUpdateInput {
  updateType: string;
  role_ids?: string[];
  is_active?: number;
  password?: string;
  passwordPlain?: string;
}
interface PasswordUpdateInput {
  userID: number;
  newPassword: string;
  newPlainPassword: string;
}

interface NewUserInput {
  email: string;
  name: string;
  password: string;
  plainPassword: string;
  role_ids: string[];
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// RFC 5321 address limit. Checked before the regex, which is quadratic on long dotted input.
const MAX_EMAIL_LENGTH = 254;

const normalizeEmail = (email: string): string => email.trim().toLowerCase();
const normalizeName = (name: string): string => name.trim().replace(/\s+/g, " ");

const validateEmailOrThrow = (email: string): string => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    throw new Error("Email cannot be empty");
  }
  if (normalizedEmail.length > MAX_EMAIL_LENGTH || !EMAIL_REGEX.test(normalizedEmail)) {
    throw new Error("Please enter a valid email address");
  }
  return normalizedEmail;
};

const validateNameOrThrow = (name: string): string => {
  const normalizedName = normalizeName(name);
  if (!normalizedName) {
    throw new Error("Name cannot be empty");
  }
  if (normalizedName.length < 2) {
    throw new Error("Name must be at least 2 characters");
  }
  if (normalizedName.length > 100) {
    throw new Error("Name must be less than 100 characters");
  }
  return normalizedName;
};

export const GetAllUsersPaginated = async (
  data: PaginationInput,
  filter?: { is_active?: number },
): Promise<UserRecordPublic[]> => {
  return await db.getUsersPaginated(data.page, data.limit, filter);
};

export const GetAllUsersPaginatedDashboard = async (
  data: PaginationInput,
  filter?: { is_active?: number },
): Promise<UserRecordDashboard[]> => {
  const users = await db.getUsersPaginated(data.page, data.limit, filter);
  if (users.length === 0) return [];

  // Batch fetch password statuses for all users
  const userIds = users.map((u) => u.id);
  const passwordData = await db.getUserPasswordHashesByIds(userIds);
  const passwordMap = new Map(passwordData.map((p: { id: number; password_hash: string }) => [p.id, p.password_hash]));

  return users.map((u) => ({
    ...u,
    has_password: !!(passwordMap.get(u.id) && passwordMap.get(u.id) !== ""),
  }));
};

export const GetAllUsers = async () => {
  return await db.getAllUsers();
};

/**
 * How many users the **instance** has.
 *
 * Kept instance-wide deliberately: the sign-in screen and the public layout use
 * it to decide whether the install has been set up at all, and an org with no
 * members of its own must not make the instance look empty. The admin users
 * list wants the org's count instead - see `GetOrgUsersCount`.
 */
export const GetUsersCount = async (filter?: { is_active?: number }) => {
  return await db.getTotalUsers(filter);
};

/** How many users the current org has, for the admin list's pagination. */
export const GetOrgUsersCount = async (filter?: { is_active?: number }) => {
  return await db.getOrgUsersCount(filter);
};

export const GetUserPasswordHashById = async (id: number) => {
  return await db.getUserPasswordHashById(id);
};

//getUserById
export const GetUserByID = async (userID: number): Promise<UserRecordPublic | undefined> => {
  return await db.getUserById(userID);
};

//getUserById with has_password for dashboard
export const GetUserByIDDashboard = async (userID: number): Promise<UserRecordDashboard | undefined> => {
  const user = await db.getUserById(userID);
  if (!user) return undefined;

  const passwordData = await db.getUserPasswordHashById(userID);
  return {
    ...user,
    has_password: !!(passwordData && passwordData.password_hash !== ""),
  };
};

//getUserByEmail
export const GetUserByEmail = async (email: string): Promise<UserRecordPublic | undefined> => {
  return await db.getUserByEmail(normalizeEmail(email));
};

/** Invitation and password reset links work only for an active account that signs in with a password. */
export const CanUseAccountLinks = (user: UserRecordPublic): boolean =>
  !!user.is_active && user.auth_provider === GC.AUTH_PROVIDER_LOCAL;

export const UpdateUserData = async (data: UserUpdateInput): Promise<number> => {
  let userID = data.userID;
  let updateKey = data.updateKey;
  let updateValue = data.updateValue;

  //if updateKey is password, throw error
  if (updateKey === "password") {
    throw new Error("Password cannot be updated using this method");
  }
  if (updateKey === "role") {
    throw new Error("Role cannot be updated using this method");
  }
  //if updateValue is empty, throw error
  if (!!!updateValue) {
    throw new Error("Update value cannot be empty");
  }

  switch (updateKey) {
    case "name":
      return await db.updateUserName(userID, updateValue);
    case "is_verified":
      return await db.updateIsVerified(userID, parseInt(updateValue));
    default:
      throw new Error("Invalid update key");
  }
};

export const CreateNewUser = async (data: NewUserInput): Promise<number[]> => {
  if (!data.role_ids || data.role_ids.length === 0) {
    throw new Error("At least one role is required");
  }

  // Validate all role_ids exist and are active
  for (const roleId of data.role_ids) {
    const role = await db.getRoleById(roleId);
    if (!role) {
      throw new Error(`Role "${roleId}" does not exist`);
    }
    if (role.status !== "ACTIVE") {
      throw new Error(`Role "${roleId}" is not active`);
    }
  }

  const normalizedEmail = validateEmailOrThrow(data.email);
  const normalizedName = validateNameOrThrow(data.name);

  //if data.password empty, throw error
  if (!!!data.password) {
    throw new Error("Password cannot be empty");
  }

  //if data.password not equal to data.plainPassword, throw error
  if (data.password !== data.plainPassword) {
    throw new Error("Passwords do not match");
  }

  if (!ValidatePassword(data.password)) {
    throw new Error(
      "Password must contain at least 8 characters, one uppercase letter, one lowercase letter and one number",
    );
  }
  let user = {
    email: normalizedEmail,
    password_hash: await HashPassword(data.password),
    name: normalizedName,
    role_ids: data.role_ids,
  };
  return await db.insertUser(user);
};

export const CreateFirstUser = async (data: { email: string; name: string; password: string }): Promise<number[]> => {
  const normalizedEmail = validateEmailOrThrow(data.email);
  const normalizedName = validateNameOrThrow(data.name);
  if (!data.password) {
    throw new Error("Password cannot be empty");
  }
  if (!ValidatePassword(data.password)) {
    throw new Error(
      "Password must contain at least one digit, one lowercase letter, one uppercase letter, and have a minimum length of 8 characters",
    );
  }
  const user = {
    email: normalizedEmail,
    password_hash: await HashPassword(data.password),
    name: normalizedName,
    role_ids: ["admin"],
    is_owner: "YES",
  };
  return await db.insertUser(user);
};

/** Returns the new hash, so the caller can sign a session for exactly this password. Never send it to a client. */
export const UpdatePassword = async (data: PasswordUpdateInput): Promise<string> => {
  let { userID, newPassword, newPlainPassword } = data;
  const user = await db.getUserById(userID);
  if (user?.auth_provider !== GC.AUTH_PROVIDER_LOCAL) {
    throw new Error("This account signs in with SSO and has no password in Kener");
  }
  if (!ValidatePassword(newPassword)) {
    throw new Error(
      "Password must contain at least 8 characters, one uppercase letter, one lowercase letter and one number",
    );
  }
  // newPassword should match newPlainPassword
  if (newPassword !== newPlainPassword) {
    throw new Error("Passwords do not match");
  }

  //hash the password
  let hashedPassword = await HashPassword(newPassword);

  await db.updateUserPassword({
    id: userID,
    password_hash: hashedPassword,
  });
  return hashedPassword;
};

export const ManualUpdateUserData = async (
<<<<<<< HEAD
  forUserId: number,
  data: ManualUserUpdateInput,
  actingUser?: { is_owner?: string } | null,
=======
  caller: Caller,
  forUserId: number,
  data: ManualUserUpdateInput,
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
): Promise<number | void> => {
  let forUser = await db.getUserById(forUserId);
  if (!forUser) {
    throw new Error("User not found");
  }

  // KENER-31. The two guards below used to key off `users.is_owner`, with a
  // comment promising they would become org-aware "in I3d". I3d shipped and they
  // did not, so on a multi-org instance both were simply wrong: a tenant's owner
  // could be stripped of their admin role by anyone holding `users.write` there,
  // and the guard that was supposed to prevent it only ever protected the one
  // account that happens to carry the instance flag.
  //
  // Which org? The one this request is acting in. `requireOrg` established it
  // before this controller was reached, having checked the caller's membership
  // first, so it is a validated answer rather than whatever the session claimed.
  const orgId = currentOrgIdOrDefault();
  // Captured as a const: `forUser` is a `let`, and TypeScript will not carry its
  // non-null narrowing into the closure below.
  const targetUserId = forUser.id;
  // `org_members` is how an org is *found*, so a query against it cannot be
  // scoped by one. See OrgsRepository's header.
  const membership = await runAcrossOrgs(() => db.getOrgMembership(orgId, targetUserId));
  // The instance superadmin overrides both guards below.
  //
  // They are there to stop an organisation being left with nobody who can
  // administer it, and the superadmin is the one account for whom that is
  // recoverable: the instance console can see the state they would create, and
  // suspending the org is available to them either way. Everyone else is
  // refused, which is what the guards are for.
  //
  // `actingUser` is optional so the many existing callers - and the tests -
  // keep working unchanged; absent, nobody overrides anything.
  const isOrgOwner = !!membership?.is_org_owner && !IsInstanceSuperadmin(actingUser);

  if (data.updateType == "role") {
    if (!data.role_ids || data.role_ids.length === 0) throw new Error("At least one role is required");
    // An organisation's owner must always retain the admin role **in that
    // organisation**.
    //
    // Roles are per-org and their ids are prefixed accordingly, so the literal
    // string "admin" is only the right answer in the default org. `roleIdFor` is
    // the same helper `provisionOrg` names the role with, which is what keeps
    // this from drifting away from the role that actually exists.
    const adminRoleId = roleIdFor(orgId, "admin");
    if (isOrgOwner && !data.role_ids.includes(adminRoleId)) {
      throw new Error("An organisation owner must retain the admin role");
    }
    // Validate all role_ids exist and are active
    for (const roleId of data.role_ids) {
      const role = await db.getRoleById(roleId);
      if (!role) {
        throw new Error(`Role "${roleId}" does not exist`);
      }
      if (role.status !== "ACTIVE") {
        throw new Error(`Role "${roleId}" is not active`);
      }
    }
<<<<<<< HEAD
    const result = await db.updateUserRoles(forUser.id, data.role_ids);
    // Their permissions just changed, so every session they hold must stop
    // being honoured. One write, and it also catches a session created while
    // this was running.
    await BumpUserEpoch(forUser.id);
    return result;
  } else if (data.updateType == "is_active") {
    if (data.is_active === undefined) throw new Error("is_active is required");
    // Two guards, because `users.is_active` is an **instance-wide** column while
    // ownership is now two different facts.
    //
    // The instance owner is the account that can always reach the instance
    // console, so deactivating it is how an operator locks themselves out of
    // their own installation for good.
    if (forUser.is_owner === "YES" && data.is_active === 0) {
      throw new Error("The instance owner's account cannot be deactivated");
    }
    // An org owner is the account that can always administer that tenant.
    // Deactivating one is instance-wide, so it does not merely remove them from
    // this org - it ends their access everywhere, and can leave an org with no
    // reachable owner at all. Demoting them first is the deliberate act that
    // makes this allowed, and `SetOrgMemberOwner` already refuses to demote the
    // last one.
    if (isOrgOwner && data.is_active === 0) {
      throw new Error("An organisation owner cannot be deactivated. Remove their ownership first.");
    }
    const result = await db.updateUserIsActive(forUser.id, data.is_active);
    if (data.is_active === 0) {
      // Deactivation has to reach sessions that already exist. `ResolveSession`
      // also refuses an inactive user, so this is belt and braces - but it is
      // the half that puts a reason on the row.
      await RevokeUserSessions(forUser.id, "deactivated");
      await BumpUserEpoch(forUser.id);
    }
    return result;
  } else if (data.updateType == "password") {
    if (!data.password || !data.passwordPlain) throw new Error("Password is required");
    const result = await UpdatePassword({
=======
    requireHeldPermissions(
      caller,
      [...(await db.getUserPermissionIdsAllRoles(forUser.id)), ...(await rolePermissionIds(data.role_ids))],
      "manualUpdate role",
      forUser.id,
    );
    return await db.updateUserRoles(forUser.id, data.role_ids);
  } else if (data.updateType == "is_active") {
    if (data.is_active === undefined) throw new Error("is_active is required");
    // Owner cannot be deactivated
    if (forUser.is_owner === "YES" && Number(data.is_active) !== 1) {
      throw new Error("Owner account cannot be deactivated");
    }
    requireHeldPermissions(
      caller,
      await db.getUserPermissionIdsAllRoles(forUser.id),
      "manualUpdate is_active",
      forUser.id,
    );
    return await db.updateUserIsActive(forUser.id, data.is_active);
  } else if (data.updateType == "password") {
    if (!data.password || !data.passwordPlain) throw new Error("Password is required");
    if (forUser.id !== caller.id) {
      if (forUser.is_owner === "YES") {
        refuse(caller, "manualUpdate password", forUser.id, "Only the owner can set the owner's password");
      }
      RequireEveryPermission(caller, "manualUpdate password", forUser.id);
    }
    await UpdatePassword({
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
      userID: forUser.id,
      newPassword: data.password,
      newPlainPassword: data.passwordPlain,
    });
    // An administrator setting somebody else's password ends every session that
    // person holds, with no exception: unlike the self-service path there is no
    // session here that is known to belong to the account's owner.
    await RevokeUserSessions(forUser.id, "password_changed");
    return result;
  } else {
    throw new Error(`Unsupported update type: ${data.updateType}`);
  }
};

/**
 * The signed-in user, or null.
 *
 * Now a thin wrapper over `ResolveSession`: the session row decides, and this
 * keeps the signature its three callers already use. See sessionController.ts
 * for what the row is checked against.
 *
 * Two things changed underneath it. The user is fetched **by id**, not by email
 * - the old lookup was a latent identity bug the moment OIDC could change an
 * address, since the session would silently follow whoever held that email
 * next. And a revoked session, an expired one, or one whose permission epoch has
 * moved on now returns null instead of being honoured.
 */
export const GetLoggedInSession = async (cookies: Cookies): Promise<UserRecordPublic | null> => {
<<<<<<< HEAD
  const resolved = await ResolveSession(cookies);
  return resolved ? resolved.user : null;
};

/** The session itself, for callers that need its id or its MFA level. */
export const GetLoggedInSessionFull = async (cookies: Cookies) => {
  return await ResolveSession(cookies);
=======
  let tokenData = cookies.get("kener-user");
  if (!!!tokenData) {
    return null;
  }
  const tokenUser = await VerifyToken(tokenData);
  if (!tokenUser || tokenUser.type !== "session") {
    return null;
  }
  const userDB = await db.getUserByEmail(tokenUser.email);
  // An address can move to another account, and the session stays with the account that signed in
  if (!userDB || userDB.id !== tokenUser.id) {
    return null;
  }
  if (!userDB.is_active) {
    return null;
  }
  const stored = await db.getUserPasswordHashById(userDB.id);
  if (!stored || tokenUser.passwordTag !== PasswordTag(stored.password_hash)) {
    return null;
  }
  // A token from before this column has no version and counts as 0, the default of the column
  if ((tokenUser.sessionVersion ?? 0) !== stored.session_version) {
    return null;
  }
  return userDB;
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
};

//given a limit return total pages
export const GetTotalUserPages = async (limit: number): Promise<number> => {
  let totalUsers = await db.getTotalUsers();
  if (!totalUsers) return 0;
  let totalPages = Math.ceil(Number(totalUsers.count) / limit);
  return totalPages;
};

//send invitation email to user for account creation
export const SendInvitationEmail = async (caller: Caller, email: string, role_ids: string[], name: string) => {
  if (!role_ids || role_ids.length === 0) {
    throw new Error("At least one role is required");
  }

  // Validate all role_ids exist and are active
  for (const roleId of role_ids) {
    const role = await db.getRoleById(roleId);
    if (!role) {
      throw new Error(`Role "${roleId}" does not exist`);
    }
    if (role.status !== "ACTIVE") {
      throw new Error(`Role "${roleId}" is not active`);
    }
  }

  const normalizedEmail = validateEmailOrThrow(email);
  const normalizedName = validateNameOrThrow(name);
  requireHeldPermissions(caller, await rolePermissionIds(role_ids), "createNewUser", normalizedEmail);

  // Check if user with this email already exists
  const existingUser = await db.getUserByEmail(normalizedEmail);
  if (existingUser) {
    throw new Error(`A user with email ${normalizedEmail} already exists`);
  }

  // The empty password marks the invitation as pending. The account is active, so deactivating it stops the invitation.
  try {
    await db.insertUser({
      email: normalizedEmail,
      password_hash: "",
      name: normalizedName,
      role_ids: role_ids,
    });
  } catch (error: unknown) {
    // Handle database constraint errors
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (errorMessage.includes("UNIQUE constraint failed") || errorMessage.includes("duplicate")) {
      throw new Error(`A user with email ${normalizedEmail} already exists`);
    }
    throw error;
  }

  const token = await GenerateToken({
    type: "invitation",
    email: normalizedEmail,
    validTill: Date.now() + 7 * 24 * 60 * 60 * 1000, //7 days
  });

  const siteData = await GetAllSiteData();
  const siteVars = siteDataToVariables(siteData);
  const siteUrl = siteVars.site_url || "";
  let link = `${siteUrl}account/invitation?view=confirm_token&token=${token}`;

  const emailVars = {
    ...siteVars,
    invitation_link: link,
  };

  const template = await GetGeneralEmailTemplateById("invite_user");
  if (template) {
    try {
      await sendEmail(
        template.template_html_body || "",
        template.template_subject || "Your Invitation to Join",
        emailVars,
        [normalizedEmail],
        undefined,
        template.template_text_body || "",
      );
    } catch (error: unknown) {
      // The user exists now, so a second Add User would be refused as a duplicate.
      console.error(`Invitation email to ${normalizedEmail} was not sent:`, error);
      throw new Error(
        "User created, but the invitation email was not sent. Open the user and select Resend Invitation.",
        { cause: error },
      );
    }
  }
};

//resend invitation email to existing user with blank password
export const ResendInvitationEmail = async (caller: Caller, email: string) => {
  const normalizedEmail = validateEmailOrThrow(email);

  const user = await db.getUserByEmail(normalizedEmail);
  if (!user) {
    throw new Error("User not found");
  }
  requireHeldPermissions(caller, await db.getUserPermissionIdsAllRoles(user.id), "resendInvitation", user.id);

  const passwordData = await db.getUserPasswordHashById(user.id);
  if (passwordData && passwordData.password_hash !== "") {
    throw new Error("User has already set their password");
  }
  if (user.auth_provider !== GC.AUTH_PROVIDER_LOCAL) {
    throw new Error("This user signs in with SSO and does not need an invitation");
  }
  if (!user.is_active) {
    throw new Error("This user is deactivated. Activate the user, then resend the invitation.");
  }

  const token = await GenerateToken({
    type: "invitation",
    email: normalizedEmail,
    validTill: Date.now() + 7 * 24 * 60 * 60 * 1000, //7 days
  });

  const siteData = await GetAllSiteData();
  const siteVars = siteDataToVariables(siteData);
  const siteUrl = siteVars.site_url || "";
  let link = `${siteUrl}account/invitation?view=confirm_token&token=${token}`;

  const emailVars = {
    ...siteVars,
    invitation_link: link,
  };

  const template = await GetGeneralEmailTemplateById("invite_user");
  if (template) {
    await sendEmail(
      template.template_html_body || "",
      template.template_subject || "Your Invitation to Join",
      emailVars,
      [user.email],
      undefined,
      template.template_text_body || "",
    );
  }
};

// send verification email with verification link
export const SendVerificationEmail = async (toUserId: number, currentUserId: number) => {
  if (!toUserId) {
    throw new Error("User ID is required");
  }

  const user = await db.getUserById(toUserId);
  if (!user) {
    throw new Error("User not found");
  }

  if (user.is_verified) {
    throw new Error("User email is already verified");
  }

  const token = await GenerateToken({
    type: "email_verification",
    email: user.email,
    validTill: Date.now() + 24 * 60 * 60 * 1000, //24 hours
  });

  const siteData = await GetAllSiteData();
  const siteVars = siteDataToVariables(siteData);
  const siteUrl = siteVars.site_url || "";
  const verificationLink = `${siteUrl}account/verify?view=confirm_token&token=${token}`;

  const emailVars = {
    ...siteVars,
    verification_link: verificationLink,
  };

  const template = await GetGeneralEmailTemplateById("verify_email");
  if (!template) {
    throw new Error("Verify email template not found");
  }
  await sendEmail(
    template.template_html_body || "",
    template.template_subject || "Verify Your Email",
    emailVars,
    [user.email],
    undefined,
    template.template_text_body || "",
  );
};

/**
 * The built-in role names an operator may not claim.
 *
 * **Keys, not ids.** They are the same string for the default org, whose roles
 * keep their bare ids, and they diverge for every org after it: a second org's
 * administrator role has id `o2_admin` and `role_key` `admin`. Checking the id
 * would let somebody in that org create a role literally called `admin`,
 * colliding with the seeded one in everything a human reads while being a
 * different row. Checking the key is what the guard always meant.
 */
const RESTRICTED_ROLE_KEYS = ["admin", "editor", "member"];
const ROLE_ID_REGEX = /^[a-z0-9_-]+$/;

const normalizeRoleId = (id: string): string => {
  return id.trim().toLowerCase().replace(/\s+/g, "_");
};

export const CreateRole = async (data: { role_id: string; name: string }): Promise<RoleRecord> => {
  const roleId = normalizeRoleId(data.role_id || "");
  const roleName = data.name?.trim();

  if (!roleId) {
    throw new Error("Role ID is required");
  }
  if (!ROLE_ID_REGEX.test(roleId)) {
    throw new Error("Role ID can only contain lowercase letters, numbers, underscores, and hyphens");
  }
  if (!roleName) {
    throw new Error("Role name is required");
  }

  if (RESTRICTED_ROLE_KEYS.includes(roleId)) {
    throw new Error(`Role ID "${roleId}" is restricted and cannot be used`);
  }

  const existing = await db.getRoleById(roleId);
  if (existing) {
    throw new Error(`Role with ID "${roleId}" already exists`);
  }

  await db.insertRole({ id: roleId, role_name: roleName });

  const created = await db.getRoleById(roleId);
  if (!created) {
    throw new Error("Failed to create role");
  }
  return created;
};

export const UpdateRole = async (
  caller: Caller,
  roleId: string,
  data: { name?: string; status?: string },
): Promise<RoleRecord> => {
  if (!roleId) {
    throw new Error("Role ID is required");
  }

  const existing = await db.getRoleById(roleId);
  if (!existing) {
    throw new Error(`Role "${roleId}" not found`);
  }

  if (existing.readonly === 1) {
    throw new Error("Readonly roles cannot be updated");
  }

  const updates: { role_name?: string; status?: string } = {};

  if (data.name !== undefined) {
    const trimmed = data.name.trim();
    if (!trimmed) {
      throw new Error("Role name cannot be empty");
    }
    updates.role_name = trimmed;
  }

  if (data.status !== undefined) {
    if (data.status !== "ACTIVE" && data.status !== "INACTIVE") {
      throw new Error("Status must be ACTIVE or INACTIVE");
    }
    if (data.status !== existing.status) {
      requireHeldPermissions(caller, await rolePermissionIds([roleId]), "updateRole", roleId);
      updates.status = data.status;
    }
  }

  if (data.name === undefined && data.status === undefined) {
    throw new Error("No valid fields to update");
  }

  await db.updateRole(roleId, updates);

  const updated = await db.getRoleById(roleId);
  if (!updated) {
    throw new Error("Failed to retrieve updated role");
  }
  return updated;
};

export const DeleteRole = async (
  caller: Caller,
  roleId: string,
  options: { action: "migrate"; targetRoleId: string } | { action: "remove" },
): Promise<{ success: true }> => {
  if (!roleId) {
    throw new Error("Role ID is required");
  }

  const existing = await db.getRoleById(roleId);
  if (!existing) {
    throw new Error(`Role "${roleId}" not found`);
  }

  if (existing.readonly === 1) {
    throw new Error("Readonly roles cannot be deleted");
  }
  requireHeldPermissions(caller, await rolePermissionIds([roleId]), "deleteRole", roleId);

  // Captured before anything moves. After `migrateUsersRole` or the cascade,
  // there is no longer a membership list to read, and these are exactly the
  // users whose permissions are about to change.
  const affectedUsers = await db.getUsersByRoleId(roleId);

  if (options.action === "migrate") {
    const targetRoleId = options.targetRoleId?.trim();
    if (!targetRoleId) {
      throw new Error("Target role ID is required for migration");
    }
    if (targetRoleId === roleId) {
      throw new Error("Target role cannot be the same as the role being deleted");
    }
    const targetRole = await db.getRoleById(targetRoleId);
    if (!targetRole) {
      throw new Error(`Target role "${targetRoleId}" not found`);
    }
    if (targetRole.status !== "ACTIVE") {
      throw new Error("Cannot migrate users to an inactive role");
    }
    requireHeldPermissions(
      caller,
      ["roles.assign_users", ...(await rolePermissionIds([targetRoleId]))],
      "deleteRole migrate",
      roleId,
    );
    await db.migrateUsersRole(roleId, targetRoleId);
  }

  // CASCADE on FK will clean up users_roles and roles_permissions
  await db.deleteRole(roleId);

  for (const user of affectedUsers) {
    await BumpUserEpoch(user.id);
  }

  return { success: true };
};

export const GetAllRoles = async (): Promise<RoleRecord[]> => {
  return await db.getAllRoles();
};

export const GetAllPermissions = async () => {
  return await db.getAllPermissions();
};

export const GetRolePermissions = async (roleId: string) => {
  const role = await db.getRoleById(roleId);
  if (!role) {
    throw new Error(`Role "${roleId}" not found`);
  }
  return await db.getRolePermissions(roleId);
};

export const UpdateRolePermissions = async (caller: Caller, roleId: string, permissionIds: string[]) => {
  const role = await db.getRoleById(roleId);
  if (!role) {
    throw new Error(`Role "${roleId}" not found`);
  }
  if (role.readonly === 1) {
    throw new Error("Readonly roles cannot have their permissions modified");
  }

  // Get current permissions
  const current = await db.getRolePermissions(roleId);
  const currentIds = new Set(current.map((p) => p.permissions_id));
  const desiredIds = new Set(permissionIds);
  requireHeldPermissions(caller, [...currentIds, ...desiredIds], "updateRolePermissions", roleId);

  // Add new permissions
  for (const pid of permissionIds) {
    if (!currentIds.has(pid)) {
      await db.addRolePermission(roleId, pid);
    }
  }

  // Remove old permissions
  for (const pid of currentIds) {
    if (!desiredIds.has(pid)) {
      await db.removeRolePermission(roleId, pid);
    }
  }

  // Every user holding this role just had their permissions change, so each one
  // needs their epoch moved on. Per user rather than a global flush: a role with
  // three members must not sign out the whole instance.
  await BumpEpochForRoleMembers(roleId);

  return await db.getRolePermissions(roleId);
};

/**
 * Moves the epoch on for everybody holding a role.
 *
 * Used wherever a *role* changes rather than a user's membership of one. Never
 * throws, for the same reason `BumpUserEpoch` does not: the permission change
 * itself has already been made, and failing here would report a completed change
 * as an error.
 */
async function BumpEpochForRoleMembers(roleId: string): Promise<void> {
  try {
    const users = await db.getUsersByRoleId(roleId);
    for (const user of users) {
      await BumpUserEpoch(user.id);
    }
  } catch (error) {
    console.error(`session: could not bump epochs for members of role "${roleId}":`, error);
  }
}

export const GetRoleUsers = async (roleId: string) => {
  const role = await db.getRoleById(roleId);
  if (!role) {
    throw new Error(`Role "${roleId}" not found`);
  }
  return await db.getUsersByRoleId(roleId);
};

export const AddUserToRole = async (caller: Caller, roleId: string, userId: number) => {
  const role = await db.getRoleById(roleId);
  if (!role) {
    throw new Error(`Role "${roleId}" not found`);
  }
  if (role.status !== "ACTIVE") {
    throw new Error(`Role "${roleId}" is not active`);
  }
  requireHeldPermissions(caller, await rolePermissionIds([roleId]), "addUserToRole", userId);
  // Check if user already in role
  const users = await db.getUsersByRoleId(roleId);
  if (users.some((u) => u.id === userId)) {
    throw new Error("User is already assigned to this role");
  }
  await db.addUserToRole(roleId, userId);
  await BumpUserEpoch(userId);
  return { success: true };
};

export const RemoveUserFromRole = async (caller: Caller, roleId: string, userId: number) => {
  if (roleId === "admin") {
    const user = await db.getUserById(userId);
    if (user && user.is_owner === "YES") {
      throw new Error("The owner cannot be removed from the admin role");
    }
  }
  requireHeldPermissions(caller, await db.getUserPermissionIdsAllRoles(userId), "removeUserFromRole", userId);
  await db.removeUserFromRole(roleId, userId);
  await BumpUserEpoch(userId);
  return { success: true };
};

export const GetUserPermissions = async (userId: number): Promise<Set<string>> => {
  const permissionIds = await db.getUserPermissionIds(userId);
  return new Set(permissionIds);
};

export const CanSeeHiddenMonitors = async (user: UserRecordPublic | null): Promise<boolean> =>
  !!user && (await GetUserPermissions(user.id)).has("monitors.read");

export const RequirePermission = (userPermissions: Set<string>, permissionId: string): void => {
  if (!userPermissions.has(permissionId)) {
    throw new Error("You do not have permission to perform this action");
  }
};

export interface Caller {
  id: number;
  permissions: Set<string>;
}

export class PermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionDeniedError";
  }
}

const ALL_PERMISSION_IDS = permissions.map((p) => p.id);

const refuse = (caller: Caller, action: string, targetId: string | number, message: string): never => {
  console.warn(`Refused ${action}: caller ${caller.id}, target ${JSON.stringify(targetId)}`);
  throw new PermissionDeniedError(message);
};

const requireHeldPermissions = (
  caller: Caller,
  needed: Iterable<string>,
  action: string,
  targetId: string | number,
): void => {
  const missing = [...new Set(needed)].filter((id) => !caller.permissions.has(id));
  if (missing.length > 0) {
    refuse(
      caller,
      action,
      targetId,
      `You do not have permission to perform this action. Missing permissions: ${missing.join(", ")}`,
    );
  }
};

export const RequireAdvancedPermission = (caller: Caller, action: string, targetId: string): void =>
  requireHeldPermissions(caller, ["advanced.write"], action, targetId);

export const RequireEveryPermission = (caller: Caller, action: string, targetId: string | number): void =>
  requireHeldPermissions(caller, ALL_PERMISSION_IDS, action, targetId);

const rolePermissionIds = async (roleIds: string[]): Promise<string[]> =>
  (await Promise.all(roleIds.map((id) => db.getRolePermissions(id)))).flat().map((p) => p.permissions_id);
