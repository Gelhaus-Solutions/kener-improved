import type { PageServerLoad } from "./$types";
<<<<<<< HEAD
import { VerifyToken } from "$lib/server/controllers/commonController.js";
import { EndSession } from "$lib/server/controllers/sessionController.js";
=======
import { CookieConfig, VerifyToken } from "$lib/server/controllers/commonController.js";
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
import db from "$lib/server/db/db.js";
import { CanUseAccountLinks, GetUserPasswordHashById } from "$lib/server/controllers/userController.js";

export const load: PageServerLoad = async ({ url, cookies }) => {
<<<<<<< HEAD
  // Clear any existing session. Goes through EndSession so the session row is
  // revoked too: deleting the cookie alone would leave a live session behind
  // that somebody with a copy of it could keep using.
  await EndSession(cookies, "invitation_accepted");

=======
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  const view = url.searchParams.get("view") || "";
  const token = url.searchParams.get("token") || "";

  // If no token or not confirm_token view, show error
  if (view !== "confirm_token" || !token) {
    return {
      valid: false,
      error: "Invalid or missing invitation link.",
      token: "",
    };
  }

  // Verify the token
  const tokenData = await VerifyToken(token);
  if (!tokenData || tokenData.type !== "invitation") {
    return {
      valid: false,
      error: "Invalid or expired invitation link.",
      token: "",
    };
  }

  const email = tokenData.email;
  if (!email) {
    return {
      valid: false,
      error: "Invalid invitation link.",
      token: "",
    };
  }

  // Check if token has expired (validTill)
  const validTill = tokenData.validTill;
  if (!validTill || Date.now() > validTill) {
    return {
      valid: false,
      error: "This invitation link has expired. Please ask your administrator to send a new one.",
      token: "",
    };
  }

  // Check if user exists with empty password (invited but not yet activated)
  const user = await db.getUserByEmail(email);
  if (!user) {
    return {
      valid: false,
      error: "No invitation found for this email address.",
      token: "",
    };
  }

  if (!CanUseAccountLinks(user)) {
    return {
      valid: false,
      error: "This invitation is no longer valid. Please contact an administrator.",
      token: "",
    };
  }

  const passwordData = await GetUserPasswordHashById(user.id);
  if (passwordData && passwordData.password_hash !== "") {
    return {
      valid: false,
      error: "This invitation has already been accepted. Please sign in instead.",
      token: "",
    };
  }

  // Clear any existing session only after confirming a valid, pending invitation
  const { name, ...options } = CookieConfig(url.protocol);
  cookies.delete(name, options);

  return {
    valid: true,
    error: "",
    token,
    email: user.email,
    name: user.name,
  };
};
