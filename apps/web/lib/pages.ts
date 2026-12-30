import type { SourcesSummary } from "@/server/data";
import type { BlocksModel } from "@/server/pages/blocks";
import type { ModelsModel } from "@/server/pages/models";
import type { OverviewModel } from "@/server/pages/overview";
import type { ProjectsModel } from "@/server/pages/projects";
import type { SessionModel, SessionsModel } from "@/server/pages/sessions";
import type { SettingsModel } from "@/server/pages/settings";

/** What each page is rendered from. */
export interface PageModels {
  overview: OverviewModel;
  sessions: SessionsModel;
  session: SessionModel;
  models: ModelsModel;
  projects: ProjectsModel;
  blocks: BlocksModel;
  settings: SettingsModel;
  "not-found": null;
}

export type PageName = keyof PageModels;

/** The server's answer to GET /api/page/<path>. */
export type PageResult = {
  [P in PageName]: {
    page: P;
    model: PageModels[P];
    /** scanned folders, prices and warnings, for the footer */
    sources: SourcesSummary;
    /** a provider is being asked for the account's limits; ask again shortly */
    checking: boolean;
  };
}[PageName];

/** The page a path shows, before its data is there. */
export function pageName(pathname: string): PageName {
  const [first = "", ...rest] = pathname.split("/").slice(1);
  if (first === "sessions" && rest.length === 2) return "session";
  if (rest.length) return "not-found";
  if (first === "") return "overview";
  return first === "sessions" || first === "models" || first === "projects" || first === "blocks" || first === "settings" ? first : "not-found";
}
