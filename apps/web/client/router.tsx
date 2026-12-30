/**
 * The dashboard's router. A location and the data its page is rendered from change together:
 * going somewhere loads the page's data first, and only then swaps the URL and the page.
 *
 * - Changing filters keeps the current page on screen until the new data is there.
 * - Going to another page waits a moment for its data, then shows the page's skeleton.
 * - Links load their page's data on hover, so most clicks show it at once.
 */
import { createContext, startTransition, use, useEffect, useMemo, useState, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import type { PageResult } from "@/lib/pages";

/** what a location shows: its data, why it couldn't be loaded, or neither while it loads */
export interface View {
  pathname: string;
  /** '' or '?…' */
  search: string;
  result?: PageResult;
  error?: string;
}

interface NavigateOptions {
  /** replace the history entry instead of adding one */
  replace?: boolean;
  /** set to false to keep the scroll position */
  scroll?: boolean;
}

/** how long a click waits for the next page's data before its skeleton shows */
const SKELETON_AFTER_MS = 150;
/** how long data loaded on hover may be used */
const PREFETCH_MS = 10_000;

const here = (): View => ({ pathname: window.location.pathname, search: window.location.search });
const keyOf = (v: Pick<View, "pathname" | "search">) => v.pathname + v.search;

let view: View | undefined;
let show: ((view: View) => void) | undefined;
/** counts navigations, so an answer that arrives after the next one started is dropped */
let turn = 0;
let navigation: Promise<void> | undefined;
const prefetched = new Map<string, { at: number; answer: Promise<View> }>();

async function load(to: View, fresh = false): Promise<View> {
  const at = { pathname: to.pathname, search: to.search };
  try {
    const res = await fetch(`/api/page${at.pathname}${at.search}`, fresh ? { headers: { "x-clausage-fresh": "1" } } : undefined);
    const body = (await res.json()) as PageResult | { error: string };
    return "page" in body ? { ...at, result: body } : { ...at, error: body.error };
  } catch {
    return { ...at, error: "The clausage server didn’t answer. Is it still running?" };
  }
}

/** The page's data from a recent hover, or loaded now. */
function loadOnce(to: View): Promise<View> {
  const hit = prefetched.get(keyOf(to));
  prefetched.delete(keyOf(to));
  return hit && Date.now() - hit.at < PREFETCH_MS ? hit.answer : load(to);
}

function commit(next: View): void {
  view = next;
  startTransition(() => show?.(next));
}

/** After the page has rendered: go to the URL's #section, or the top. */
function scrollAfterRender(hash: string): void {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const target = hash.length > 1 ? document.getElementById(decodeURIComponent(hash.slice(1))) : null;
      if (target) target.scrollIntoView();
      else window.scrollTo(0, 0);
    }),
  );
}

async function go(to: URL, { replace = false, scroll = true }: NavigateOptions): Promise<void> {
  const mine = ++turn;
  const next: View = { pathname: to.pathname, search: to.search };
  const samePage = view?.pathname === next.pathname;
  const answer = loadOnce(next);
  let moved = false;
  const move = (v: View) => {
    if (!moved) window.history[replace ? "replaceState" : "pushState"](null, "", to.pathname + to.search + to.hash);
    commit(v);
    if (!moved && scroll) scrollAfterRender(to.hash);
    moved = true;
  };
  if (!samePage) {
    const first = await Promise.race([answer, new Promise<undefined>((resolve) => setTimeout(resolve, SKELETON_AFTER_MS, undefined))]);
    if (mine !== turn) return;
    if (!first) move(next);
  }
  const loaded = await answer;
  if (mine === turn) move(loaded);
}

function navigate(href: string, options: NavigateOptions = {}): Promise<void> {
  const to = new URL(href, window.location.href);
  if (to.origin !== window.location.origin) {
    window.location.assign(to);
    return Promise.resolve();
  }
  // Only the #section differs: nothing to load.
  if (view && to.hash && keyOf(view) === to.pathname + to.search) {
    window.history[options.replace ? "replaceState" : "pushState"](null, "", to);
    scrollAfterRender(to.hash);
    return Promise.resolve();
  }
  const p = go(to, options).finally(() => {
    if (navigation === p) navigation = undefined;
  });
  return (navigation = p);
}

export const router = {
  push: (href: string, options?: NavigateOptions) => navigate(href, options),
  replace: (href: string, options?: NavigateOptions) => navigate(href, { ...options, replace: true }),

  /** Load the current page's data again; `fresh` also checks the logs for changes. */
  async refresh({ fresh = false }: { fresh?: boolean } = {}): Promise<void> {
    prefetched.clear();
    await navigation;
    if (!view) return;
    const mine = turn;
    const next = await load(view, fresh);
    // Left the page meanwhile, or a background refresh failed: keep what is on screen.
    if (mine !== turn || !view || (next.error && view.result)) return;
    commit(next);
  },

  /** Set search params that only the browser uses (a table's page or search) without loading anything. */
  setLocalParams(patch: Record<string, string | null>): void {
    const url = new URL(window.location.href);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === "") url.searchParams.delete(k);
      else url.searchParams.set(k, v);
    }
    window.history.replaceState(null, "", url);
    if (view) commit({ ...view, search: url.search });
  },

  prefetch(href: string): void {
    const to = new URL(href, window.location.href);
    const next: View = { pathname: to.pathname, search: to.search };
    const key = keyOf(next);
    if (to.origin !== window.location.origin || (view && key === keyOf(view))) return;
    const hit = prefetched.get(key);
    if (hit && Date.now() - hit.at < PREFETCH_MS) return;
    prefetched.set(key, { at: Date.now(), answer: load(next) });
  },
};

// ---------------------------------------------------------------------------------------------

const ViewContext = createContext<View | null>(null);

/** The data the server put in index.html, when it had it in time. */
function initialView(): View {
  const text = document.getElementById("page-data")?.textContent;
  return { ...here(), ...(text ? { result: JSON.parse(text) as PageResult } : {}) };
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState(() => (view ??= initialView()));

  useEffect(() => {
    show = setCurrent;
    if (view && !view.result) void go(new URL(window.location.href), { replace: true, scroll: window.location.hash !== "" });
    else if (window.location.hash) scrollAfterRender(window.location.hash);
    const onPop = () => {
      if (view && keyOf(view) === keyOf(here())) return; // only the #section changed
      const mine = ++turn;
      const to = here();
      void loadOnce(to).then((v) => {
        if (mine === turn) commit(v);
      });
    };
    window.addEventListener("popstate", onPop);
    return () => {
      show = undefined;
      window.removeEventListener("popstate", onPop);
    };
  }, []);

  // A provider is still answering about the account's limits: fetch the page again for its answer.
  const checking = current.result?.checking ? current : undefined;
  useEffect(() => {
    if (!checking) return;
    const id = setTimeout(() => void router.refresh(), 1500);
    return () => clearTimeout(id);
  }, [checking]);

  return <ViewContext value={current}>{children}</ViewContext>;
}

export function useView(): View {
  const current = use(ViewContext);
  if (!current) throw new Error("clausage pages need RouterProvider");
  return current;
}

export const usePathname = (): string => useView().pathname;

export function useSearchParams(): URLSearchParams {
  const { search } = useView();
  return useMemo(() => new URLSearchParams(search), [search]);
}

/** A link within the dashboard. */
export function Link({ href, onClick, onPointerEnter, onFocus, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const follow = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (props.target && props.target !== "_self")) return;
    e.preventDefault();
    void navigate(href);
  };
  return (
    <a
      {...props}
      href={href}
      onClick={follow}
      onPointerEnter={(e) => {
        onPointerEnter?.(e);
        router.prefetch(href);
      }}
      onFocus={(e) => {
        onFocus?.(e);
        router.prefetch(href);
      }}
    />
  );
}
