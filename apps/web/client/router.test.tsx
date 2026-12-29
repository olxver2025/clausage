import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PageResult } from "@/lib/pages";

type Router = typeof import("./router");
let r: Router;
/** requests waiting for an answer, by path */
let waiting: Map<string, (result: object) => void>;
let calls: Array<{ url: string; fresh: boolean }>;

function Shown() {
  const { pathname, search, result, error } = r.useView();
  return <output>{`${pathname}${search} ${error ?? (result ? (result as unknown as { page: string }).page : "loading")}`}</output>;
}
const shown = () => screen.getByRole("status").textContent;
const url = () => window.location.pathname + window.location.search;
const answer = (path: string, page: string, more: object = {}) =>
  act(async () => {
    waiting.get(path)!({ page, model: null, sources: {}, checking: false, ...more } as unknown as PageResult);
    waiting.delete(path);
  });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  waiting = new Map();
  calls = [];
  window.scrollTo = vi.fn();
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    calls.push({ url: path, fresh: Boolean(init?.headers) });
    return new Promise<Response>((resolve) => waiting.set(path.replace("/api/page", ""), (body) => resolve(Response.json(body))));
  });
  window.history.replaceState(null, "", "/");
  document.body.innerHTML = `<script type="application/json" id="page-data">{"page":"overview","model":null,"sources":{},"checking":false}</script>`;
  r = await import("./router");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const mount = () =>
  render(
    <r.RouterProvider>
      <r.Link href="/models">Models</r.Link>
      <Shown />
    </r.RouterProvider>,
  );

test("the first page comes from index.html without a request", async () => {
  mount();
  await act(async () => {});
  expect(shown()).toBe("/ overview");
  expect(calls).toEqual([]);
});

test("without data in index.html the page asks for it", async () => {
  document.getElementById("page-data")!.remove();
  mount();
  expect(shown()).toBe("/ loading");
  await answer("/", "overview");
  expect(shown()).toBe("/ overview");
  expect(window.history.length).toBeLessThan(50);
});

test("filter changes keep the page and its URL until the data is there", async () => {
  mount();
  act(() => void r.router.replace("/?range=7d", { scroll: false }));
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(shown()).toBe("/ overview");
  expect(url()).toBe("/");
  await answer("/?range=7d", "overview");
  expect(shown()).toBe("/?range=7d overview");
  expect(url()).toBe("/?range=7d");
});

test("another page shows its skeleton when its data takes a while", async () => {
  mount();
  fireEvent.click(screen.getByText("Models"));
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(shown()).toBe("/ overview");
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(shown()).toBe("/models loading");
  expect(url()).toBe("/models");
  await answer("/models", "models");
  expect(shown()).toBe("/models models");
});

test("an answer that was overtaken by a later navigation is dropped", async () => {
  mount();
  act(() => void r.router.replace("/?range=7d"));
  act(() => void r.router.replace("/?range=90d"));
  await answer("/?range=90d", "overview");
  await answer("/?range=7d", "overview");
  expect(shown()).toBe("/?range=90d overview");
  expect(url()).toBe("/?range=90d");
});

test("hovering a link loads its page once, and the click uses it", async () => {
  mount();
  const link = screen.getByText("Models");
  fireEvent.pointerEnter(link);
  fireEvent.focus(link);
  await answer("/models", "models");
  fireEvent.click(link);
  await act(async () => {});
  expect(shown()).toBe("/models models");
  expect(calls).toHaveLength(1);
});

test("clicks meant for a new tab are left to the browser", async () => {
  mount();
  const click = (init: MouseEventInit) => fireEvent.click(screen.getByText("Models"), init);
  const stop = (e: Event) => e.preventDefault(); // jsdom can't navigate
  window.addEventListener("click", stop);
  click({ metaKey: true });
  click({ ctrlKey: true });
  window.removeEventListener("click", stop);
  expect(calls).toEqual([]);
});

test("refresh asks for fresh data and keeps the page when it fails", async () => {
  mount();
  act(() => void r.router.refresh({ fresh: true }));
  await act(async () => {});
  expect(calls).toEqual([{ url: "/api/page/", fresh: true }]);
  await act(async () => waiting.get("/")!({ error: "disk on fire" }));
  expect(shown()).toBe("/ overview");
});

test("a page still waiting for account limits is loaded again", async () => {
  mount();
  act(() => void r.router.refresh());
  await act(async () => {});
  await answer("/", "overview", { checking: true });
  expect(calls).toHaveLength(1);
  await act(() => vi.advanceTimersByTimeAsync(1600));
  expect(calls).toHaveLength(2);
  await answer("/", "overview");
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(calls).toHaveLength(2);
});

test("back returns to the page before, and local params load nothing", async () => {
  mount();
  fireEvent.click(screen.getByText("Models"));
  await act(async () => {});
  await answer("/models", "models");
  act(() => r.router.setLocalParams({ q: "x", page: null }));
  expect(shown()).toBe("/models?q=x models");
  expect(calls).toHaveLength(1);
  window.history.replaceState(null, "", "/");
  act(() => void window.dispatchEvent(new PopStateEvent("popstate")));
  await act(async () => {});
  await answer("/", "overview");
  expect(shown()).toBe("/ overview");
});
