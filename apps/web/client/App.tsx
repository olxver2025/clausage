import { Fragment, useEffect, type ReactNode } from "react";
import { PageHeader } from "@/components/Panel";
import { PanelSkeleton } from "@/components/Skeleton";
import { AgentBridge } from "@/components/shell/AgentBridge";
import { AppPreferences } from "@/components/shell/AppPreferences";
import { FilterBar } from "@/components/shell/FilterBar";
import { LiveStatusLink, LiveUpdater } from "@/components/shell/LiveUpdater";
import { NavigationProvider, PendingRegion } from "@/components/shell/navigation";
import { NavLinks } from "@/components/shell/NavLinks";
import { SourcesFooter } from "@/components/shell/SourcesFooter";
import { pageName, type PageName, type PageResult } from "@/lib/pages";
import { Blocks } from "@/pages/Blocks";
import { Models } from "@/pages/Models";
import { NotFound } from "@/pages/NotFound";
import { Overview } from "@/pages/Overview";
import { Projects } from "@/pages/Projects";
import { Session } from "@/pages/Session";
import { Sessions } from "@/pages/Sessions";
import { Settings } from "@/pages/Settings";
import { Link, RouterProvider, useView } from "./router";

const TITLES: Record<PageName, string> = {
  overview: "Overview",
  sessions: "Sessions",
  session: "Session",
  models: "Models",
  projects: "Projects",
  blocks: "Blocks & limits",
  settings: "Settings",
  "not-found": "Not found",
};

function pageView(result: PageResult): ReactNode {
  switch (result.page) {
    case "overview":
      return <Overview model={result.model} />;
    case "sessions":
      return <Sessions model={result.model} />;
    case "session":
      return <Session model={result.model} />;
    case "models":
      return <Models model={result.model} />;
    case "projects":
      return <Projects model={result.model} />;
    case "blocks":
      return <Blocks model={result.model} />;
    case "settings":
      return <Settings model={result.model} />;
    case "not-found":
      return <NotFound />;
  }
}

function Page() {
  const { pathname, result, error } = useView();
  const page = result?.page ?? pageName(pathname);
  useEffect(() => {
    document.title = `${TITLES[page]} · clausage`;
  }, [page]);

  // Keyed by path: another session's page starts with its own state, a filter change keeps it.
  if (result) return <Fragment key={pathname}>{pageView(result)}</Fragment>;
  return (
    <>
      <PageHeader title={TITLES[page]} />
      {error ? (
        <p role="alert" className="panel px-3 py-4 text-sm text-critical sm:px-4">
          Could not read usage data: {error}
        </p>
      ) : (
        <PanelSkeleton height={480} />
      )}
    </>
  );
}

function Footer() {
  const { result } = useView();
  return result ? <SourcesFooter summary={result.sources} /> : <p className="text-xs text-fg-3">Scanning local logs…</p>;
}

export function App() {
  return (
    <AppPreferences>
      <RouterProvider>
        <NavigationProvider>
          <a href="#content" className="skip-link">
            Skip to content
          </a>
          <div className="app-shell">
            <aside className="app-sidebar">
              <Link href="/" className="brand">
                clausage
              </Link>
              <nav aria-label="Main" className="app-nav">
                <NavLinks />
              </nav>
              <div className="mt-auto hidden lg:block">
                <LiveStatusLink />
              </div>
            </aside>
            <div className="app-main">
              <header className="app-header">
                <FilterBar />
              </header>
              <PendingRegion className="flex-1">
                <main id="content" tabIndex={-1} className="app-content">
                  <Page />
                </main>
              </PendingRegion>
              <footer className="app-footer">
                <Footer />
              </footer>
            </div>
          </div>
          <LiveUpdater />
          <AgentBridge />
        </NavigationProvider>
      </RouterProvider>
    </AppPreferences>
  );
}
