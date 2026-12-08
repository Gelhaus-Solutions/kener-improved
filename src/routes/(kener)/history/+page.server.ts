import type { PageServerLoad } from "./$types";
import { ThrowIfGated } from "$lib/server/access/gate";

// KENER-63. The history loads its data in the browser; this only answers 401
// with the way in when the home page is closed to the reader.
export const load: PageServerLoad = async ({ locals }) => {
  ThrowIfGated(locals);
  return {};
};
