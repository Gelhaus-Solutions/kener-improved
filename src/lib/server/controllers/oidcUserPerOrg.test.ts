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
const deactivated = new Set<string>();

vi.mock("$lib/server/db/db", () => ({
  default: {
    getUserByOidcSubject: vi.fn(async (issuer: string, sub: string) => {
      const user = users.find((u) => u.oidc_issuer === issuer && u.oidc_sub === sub);
      return user ? { ...user, role_ids: ["member"], is_active: 1 } : undefined;
    }),
    getUserByEmail: vi.fn(async (email: string) => users.find((u) => u.email === email)),
    insertUser: vi.fn(async (data: { email: string; oidc_issuer: string; oidc_sub: string }) => {
      const id = users.length + 1;
      users.push({ id, email: data.email, oidc_issuer: data.oidc_issuer, oidc_sub: data.oidc_sub });
      return [id];
    }),
    isOrgMember: vi.fn(async (orgId: number, userId: number) => members.has(`${orgId}:${userId}`)),
    getOrgMembership: vi.fn(async (orgId: number, userId: number) =>
      members.has(`${orgId}:${userId}`)
        ? { org_id: orgId, user_id: userId, is_active: deactivated.has(`${orgId}:${userId}`) ? 0 : 1 }
        : undefined,
    ),
    getScimGroupNamesForUser: vi.fn(async () => []),
    addOrgMember: vi.fn(async (orgId: number, userId: number) => {
      members.add(`${orgId}:${userId}`);
    }),
    getAllOidcGroupRoleMappings: vi.fn(async () => []),
    getOidcRoleIdsForGroups: vi.fn(async () => []),
    getUserRoleIds: vi.fn(async () => ["member"]),
    updateUserRoles: vi.fn(async () => {}),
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
    deactivated.clear();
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

  it("refuses a member their org's provisioning deactivated, whatever auto-create says", async () => {
    deactivated.add("2:1");
    await expect(
      runWithOrg(2, () =>
        FindOrCreateOidcUser(settings(true), {
          issuer: ACME,
          sub: "s-1",
          email: "enno@acme.example",
          name: "Enno",
          groups: [],
        }),
      ),
    ).rejects.toMatchObject({ code: "account_deactivated" });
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
