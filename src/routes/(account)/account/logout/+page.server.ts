import { redirect } from "@sveltejs/kit";
import type { Actions, PageServerLoad } from "./$types";
import serverResolve from "$lib/server/resolver.js";
<<<<<<< HEAD
import { EndSession } from "$lib/server/controllers/sessionController.js";
=======
import { CookieConfig } from "$lib/server/controllers/commonController";
import { GetLoggedInSession } from "$lib/server/controllers/userController";
import db from "$lib/server/db/db.js";
>>>>>>> 647f20ce842d427c3b99e35695b11a142f0402c0

export const load: PageServerLoad = async () => {
  throw redirect(302, serverResolve("/account/signin"));
};

export const actions: Actions = {
<<<<<<< HEAD
  default: async ({ cookies }) => {
    // Revokes the session row and then clears the cookie. Deleting the cookie
    // alone was the whole of logging out before, which meant a copied cookie
    // stayed valid for its remaining year after the user pressed "log out".
    await EndSession(cookies, "logout");
=======
  default: async ({ cookies, request }) => {
    // "Log out everywhere" ends every session of the signed-in user. "Log out" ends only this browser's.
    // A body that cannot be read is a plain "Log out"
    if ((await request.formData().catch(() => null))?.has("everywhere")) {
      const user = await GetLoggedInSession(cookies);
      if (user) await db.endUserSessions(user.id);
    }
    // The browser keeps the cookie unless Secure and the path match the ones sign-in set
    const { name, ...options } = CookieConfig();
    cookies.delete(name, options);
>>>>>>> 647f20ce842d427c3b99e35695b11a142f0402c0
    throw redirect(302, serverResolve("/account/signin"));
  },
};
