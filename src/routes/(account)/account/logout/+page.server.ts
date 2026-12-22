import { redirect } from "@sveltejs/kit";
import type { Actions, PageServerLoad } from "./$types";
import serverResolve from "$lib/server/resolver.js";
<<<<<<< HEAD
import { EndSession } from "$lib/server/controllers/sessionController.js";
=======
import { CookieConfig } from "$lib/server/controllers/commonController";
>>>>>>> 5a8d413bb81e63097585c35807f5945ba96e5b09

export const load: PageServerLoad = async () => {
  throw redirect(302, serverResolve("/account/signin"));
};

export const actions: Actions = {
  default: async ({ cookies }) => {
<<<<<<< HEAD
    // Revokes the session row and then clears the cookie. Deleting the cookie
    // alone was the whole of logging out before, which meant a copied cookie
    // stayed valid for its remaining year after the user pressed "log out".
    await EndSession(cookies, "logout");
=======
    // The browser keeps the cookie unless Secure and the path match the ones sign-in set
    const { name, ...options } = CookieConfig();
    cookies.delete(name, options);
>>>>>>> 5a8d413bb81e63097585c35807f5945ba96e5b09
    throw redirect(302, serverResolve("/account/signin"));
  },
};
