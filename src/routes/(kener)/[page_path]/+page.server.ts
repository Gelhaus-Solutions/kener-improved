import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";
import { GetPageDashboardData } from "$lib/server/controllers/dashboardController.js";
import { ThrowIfGated } from "$lib/server/access/gate";

export const load: PageServerLoad = async ({ params, parent, locals }) => {
  ThrowIfGated(locals);
  const layoutData = await parent();
  const dashboardData = await GetPageDashboardData(params.page_path, layoutData);
  if (!dashboardData) {
    throw error(404, "Page Not Found");
  }

  return {
    ...dashboardData,
  };
};
