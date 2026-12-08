// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
  namespace App {
    interface Error {
      message: string;
      // KENER-63. Set on the 401 a closed private page answers with, so the
      // error page can offer the way in: the page password or viewer sign-in.
      gate?: import("$lib/server/access/gate").GateInfo;
    }
    interface Locals {
      // Set by requestIdHandle, first in the hooks sequence. Always present.
      requestId?: string;
      // Example: set by hooks.server.ts after validating a cookie/JWT.
      user?: import("$lib/server/types/auth").SessionUser;
      // Set by hooks.server.ts for /api/monitors/:monitor_tag/* routes
      monitor?: import("$lib/server/types/db").MonitorRecordTyped;
      // Set by hooks.server.ts for /api/incidents/:incident_id/* routes
      incident?: Omit<import("$lib/server/types/db").IncidentRecord, "incident_source">;
      // Set by hooks.server.ts for /api/maintenances/:maintenance_id/* routes
      maintenance?: import("$lib/server/types/db").MaintenanceRecord;
      // Set by hooks.server.ts for /api/pages/:page_path/* routes
      page?: import("$lib/server/types/db").PageRecord;
      // G4. Set by orgResolveHandle when the request arrived on a hostname bound
      // to a specific page, so the site root serves that page instead of the
      // home page. Absent for every other request, including all API traffic:
      // the hostname is not the discriminator there. See http/orgResolve.ts.
      pageId?: number;
      pagePath?: string;
      // The API key behind a bearer-authenticated /api/* request, with the
      // scopes it was granted. Set by hooks.server.ts once the key resolves,
      // and the thing route handlers should consult rather than re-reading the
      // Authorization header.
      apiKey?: import("$lib/server/controllers/apiController").ApiKeyPrincipal;
      // KENER-63. Set by readerAccessHandle when the page or monitor this route
      // shows is closed to the reader; the route's load then answers 401.
      readerGate?: import("$lib/server/access/gate").GateInfo;
    }

    interface PageData {
      // Example: anything you return from load functions.
      currentUser?: import("$lib/server/types/auth").SessionUser;
    }
    // interface PageState {}
    // interface Platform {}
  }
}

export {};
