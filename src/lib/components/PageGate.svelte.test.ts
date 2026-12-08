import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";

const state = vi.hoisted(() => ({
  page: {
    url: new URL("http://local/northwind"),
    params: { page_path: "northwind" } as Record<string, string>,
    error: { message: "Sign in to view this page" },
    data: { switcherPages: [] as unknown[] },
  },
}));

vi.mock("$app/state", () => state);
vi.mock("$app/paths", () => ({ base: "", resolve: (path: string) => path }));

const PageGate = (await import("./PageGate.svelte")).default;

const passwordGate = { via: "password" as const, pagePath: "northwind", pageTitle: "Customer: Northwind" };
const viewerGate = { via: "viewer" as const, pagePath: "northwind", pageTitle: "Customer: Northwind" };

function at(search: string) {
  state.page.url = new URL(`http://local/northwind${search}`);
}

function formOf(element: Element | undefined): HTMLFormElement {
  const form = element?.closest("form");
  if (!form) throw new Error("not inside a form");
  return form;
}

function field(form: HTMLFormElement, name: string): string | null {
  return (form.elements.namedItem(name) as HTMLInputElement | null)?.value ?? null;
}

/**
 * KENER-63. The way into a closed page. Each step posts to its own endpoint
 * with the fields that endpoint reads, and comes back to the same page.
 */
describe("PageGate", () => {
  beforeEach(() => at(""));

  it("asks a password page for its password, posting the page and the way back", async () => {
    const screen = await render(PageGate, { gate: passwordGate });

    await expect.element(screen.getByRole("heading", { name: "Customer: Northwind" })).toBeInTheDocument();
    const form = formOf(screen.getByPlaceholder("Password").element());
    expect(form.getAttribute("action")).toBe("/viewer/unlock");
    expect(form.method).toBe("post");
    expect(field(form, "page_path")).toBe("northwind");
    expect(field(form, "next")).toBe("/northwind");
    expect(screen.getByPlaceholder("Password").element().getAttribute("autocomplete")).toBe("current-password");
  });

  it("says a wrong password, tied to the field", async () => {
    at("?access=wrong");
    const screen = await render(PageGate, { gate: passwordGate });

    await expect.element(screen.getByText("Wrong password.")).toBeInTheDocument();
    const input = screen.getByPlaceholder("Password").element();
    expect(input.getAttribute("aria-describedby")).toBe("gate-error");
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  it("asks a viewers page for an address, with no password field", async () => {
    const screen = await render(PageGate, { gate: viewerGate });

    const email = screen.getByPlaceholder("you@company.com");
    await expect.element(email).toBeInTheDocument();
    expect(formOf(email.element()).getAttribute("action")).toBe("/viewer/code");
    expect(field(formOf(email.element()), "next")).toBe("/northwind");
    expect(screen.getByPlaceholder("Password").elements()).toHaveLength(0);
  });

  it("offers email sign-in on a password page", async () => {
    const screen = await render(PageGate, { gate: passwordGate });

    await screen.getByRole("button", { name: "Sign in with email instead" }).click();
    await expect.element(screen.getByPlaceholder("you@company.com")).toBeInTheDocument();
    expect(screen.getByPlaceholder("Password").elements()).toHaveLength(0);
  });

  it("asks for the code once it is sent, on either kind of page", async () => {
    at("?access=code-sent");
    const screen = await render(PageGate, { gate: passwordGate });

    const code = screen.getByPlaceholder("6-digit code");
    await expect.element(code).toBeInTheDocument();
    expect(formOf(code.element()).getAttribute("action")).toBe("/viewer/signin");
    expect(field(formOf(code.element()), "next")).toBe("/northwind");
    expect(code.element().getAttribute("autocomplete")).toBe("one-time-code");
    expect(screen.getByText(/a code is on its way/).elements()).toHaveLength(1);
  });

  it("says a wrong code on the code step", async () => {
    at("?access=wrong-code");
    const screen = await render(PageGate, { gate: viewerGate });

    await expect.element(screen.getByText("Wrong or expired code.")).toBeInTheDocument();
    expect(screen.getByPlaceholder("6-digit code").element().getAttribute("aria-describedby")).toBe("gate-error");
  });

  it("says a throttled try on any step", async () => {
    at("?access=throttled");
    const screen = await render(PageGate, { gate: viewerGate });

    await expect.element(screen.getByText("Too many tries. Wait a few minutes.")).toBeInTheDocument();
  });

  it("has no password form for a monitor that is only on closed pages", async () => {
    const screen = await render(PageGate, { gate: { via: "viewer", pagePath: null, pageTitle: null } });

    await expect.element(screen.getByRole("heading", { name: "Sign in to view this page" })).toBeInTheDocument();
    await expect.element(screen.getByPlaceholder("you@company.com")).toBeInTheDocument();
  });
});
