import { beforeEach, describe, expect, it, vi } from "vitest";

// Signing in through an org's own provider: accounts are found by issuer and
// subject, and an existing account joins a second org only where that org's
// settings let a provider create accounts.

interface User {
  id: number;
  email: string;
  oidc_issuer: string;
  oidc_sub: string;
}

const users: User[] = [];
const members = new Set<string>();
// `users_roles`, per org.
const userRoles = new Map<string, string[]>();

// Role ids are per org, and the default org's are the bare keys.
const ORG_ROLES: Record<number, string[]> = {
  1: ["admin", "editor", "member"],
  2: ["o2_admin", "o2_editor", "o2_member"],
  3: ["o3_admin", "o3_editor", "o3_member", "o3_support"],
};

async function currentOrg() {
  const { currentOrgIdOrDefault } = await import("$lib/server/db/orgContext");
  return currentOrgIdOrDefault();
}

vi.mock("$lib/server/db/db", () => ({
  default: {
    getRoleById: vi.fn(async (id: string) => (ORG_ROLES[await currentOrg()].includes(id) ? { id } : undefined)),
    getAllRoles: vi.fn(async () => ORG_ROLES[await currentOrg()].map((id) => ({ id }))),
    getUserByOidcSubject: vi.fn(async (issuer: string, sub: string) => {
      const user = users.find((u) => u.oidc_issuer === issuer && u.oidc_sub === sub);
      return user ? { ...user, role_ids: ["member"], is_active: 1 } : undefined;
    }),
    getUserByEmail: vi.fn(async (email: string) => users.find((u) => u.email === email)),
    insertUser: vi.fn(async (data: { email: string; oidc_issuer: string; oidc_sub: string; role_ids: string[] }) => {
      const id = users.length + 1;
      users.push({ id, email: data.email, oidc_issuer: data.oidc_issuer, oidc_sub: data.oidc_sub });
      userRoles.set(`${await currentOrg()}:${id}`, data.role_ids);
      return [id];
    }),
    isOrgMember: vi.fn(async (orgId: number, userId: number) => members.has(`${orgId}:${userId}`)),
    addOrgMember: vi.fn(async (orgId: number, userId: number) => {
      members.add(`${orgId}:${userId}`);
    }),
    getAllOidcGroupRoleMappings: vi.fn(async () => []),
    getOidcRoleIdsForGroups: vi.fn(async () => []),
    getUserRoleIds: vi.fn(async (userId: number) => userRoles.get(`${await currentOrg()}:${userId}`) ?? []),
    updateUserRoles: vi.fn(async (userId: number, roleIds: string[]) => {
      userRoles.set(`${await currentOrg()}:${userId}`, roleIds);
    }),
    updateUserProfile: vi.fn(async () => {}),
  },
}));

const { FindOrCreateOidcUser, NormaliseIssuer, OidcLoginError } = await import("./oidcController.js");
const { runWithOrg } = await import("$lib/server/db/orgContext");

const settings = (autoCreate: boolean) =>
  ({
    enabled: true,
    provider_name: "SSO",
    issuer_url: "https://id.acme.example",
    client_id: "kener",
    client_secret: "",
    scopes: "openid email profile",
    groups_claim: "groups",
    allow_local_login: true,
    auto_create_users: autoCreate,
    default_role_id: "member",
  }) as const;

const ACME = "https://id.acme.example";
const OTHER = "https://id.other.example";

describe("FindOrCreateOidcUser", () => {
  beforeEach(() => {
    users.length = 0;
    members.clear();
    userRoles.clear();
    users.push({ id: 1, email: "enno@acme.example", oidc_issuer: ACME, oidc_sub: "s-1" });
    members.add("2:1");
  });

  it("finds the account by issuer and subject", async () => {
    const user = await runWithOrg(2, () =>
      FindOrCreateOidcUser(settings(false), {
        issuer: ACME,
        sub: "s-1",
        email: "enno@acme.example",
        name: "Enno",
        groups: [],
      }),
    );
    expect(user.id).toBe(1);
  });

  it("does not let another provider claim the account with the same subject", async () => {
    const user = await runWithOrg(3, () =>
      FindOrCreateOidcUser(settings(true), {
        issuer: OTHER,
        sub: "s-1",
        email: "mallory@other.example",
        name: "M",
        groups: [],
      }),
    );
    expect(user.id).not.toBe(1);
    expect(user.oidc_issuer).toBe(OTHER);
  });

  it("refuses an account in an org it is not a member of when auto-create is off", async () => {
    await expect(
      runWithOrg(3, () =>
        FindOrCreateOidcUser(settings(false), {
          issuer: ACME,
          sub: "s-1",
          email: "enno@acme.example",
          name: "Enno",
          groups: [],
        }),
      ),
    ).rejects.toBeInstanceOf(OidcLoginError);
    expect(members.has("3:1")).toBe(false);
  });

  it("adds the account to the org when that org lets its provider create accounts", async () => {
    await runWithOrg(3, () =>
      FindOrCreateOidcUser(settings(true), {
        issuer: ACME,
        sub: "s-1",
        email: "enno@acme.example",
        name: "Enno",
        groups: [],
      }),
    );
    expect(members.has("3:1")).toBe(true);
  });
});

describe("the role a sign-in gets when no group mapping matches", () => {
  beforeEach(() => {
    users.length = 0;
    members.clear();
    userRoles.clear();
    users.push({ id: 1, email: "enno@acme.example", oidc_issuer: ACME, oidc_sub: "s-1" });
    members.add("3:1");
  });

  const signIn = (orgId: number, sub: string, defaultRoleId: string) =>
    runWithOrg(orgId, () =>
      FindOrCreateOidcUser(
        { ...settings(true), default_role_id: defaultRoleId },
        { issuer: ACME, sub, email: sub === "s-1" ? "enno@acme.example" : "new@acme.example", name: "N", groups: [] },
      ),
    );

  it.each([
    [1, "member", "member"],
    [3, "member", "o3_member"],
    [3, "", "o3_member"],
    [3, "admin", "o3_member"],
    [3, "o3_support", "o3_support"],
  ])("a new account in org %i with the default %j gets %s", async (orgId, configured, expected) => {
    const user = await signIn(orgId, "s-2", configured);
    expect(userRoles.get(`${orgId}:${user.id}`)).toEqual([expected]);
  });

  it("an account joining an org gets that org's member role", async () => {
    members.delete("3:1");
    await signIn(3, "s-1", "member");
    expect(userRoles.get("3:1")).toEqual(["o3_member"]);
  });

  it.each(["member", ""])("replaces another org's role held here (default %j)", async (configured) => {
    userRoles.set("3:1", ["member"]);
    await signIn(3, "s-1", configured);
    expect(userRoles.get("3:1")).toEqual(["o3_member"]);
  });

  it("keeps this org's manually assigned roles", async () => {
    userRoles.set("3:1", ["member", "o3_support"]);
    await signIn(3, "s-1", "member");
    expect(userRoles.get("3:1")).toEqual(["o3_support", "o3_member"]);
  });
});

describe("NormaliseIssuer", () => {
  it("drops trailing slashes and whitespace", () => {
    expect(NormaliseIssuer(" https://auth.example.com/application/o/kener/ ")).toBe(
      "https://auth.example.com/application/o/kener",
    );
    expect(NormaliseIssuer("https://id.example.com")).toBe("https://id.example.com");
  });
});
