import { vi } from "vitest";

/** A stand-in for client/router whose URL tests can set and whose router records replace() calls. */
export const nav = {
  pathname: "/",
  params: new URLSearchParams(),
  replace: vi.fn(async (href: string) => {
    const q = href.split("?")[1] ?? "";
    nav.params = new URLSearchParams(q);
  }),
  reset(query = "") {
    nav.pathname = "/";
    nav.params = new URLSearchParams(query);
    nav.replace.mockClear();
  },
};

export const routerMock = {
  usePathname: () => nav.pathname,
  useSearchParams: () => nav.params,
  router: { replace: nav.replace, push: nav.replace, refresh: vi.fn(async () => {}), prefetch: vi.fn(), setLocalParams: vi.fn() },
};
