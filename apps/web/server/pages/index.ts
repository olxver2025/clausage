import { safeDecode } from "@/components/sessions/links";
import { parseFilters } from "@/lib/filters";
import type { PageResult } from "@/lib/pages";
import { isToolId } from "@/lib/tools";
import { clearUsageCache, getSourcesSummary } from "../data";
import { blocksModel } from "./blocks";
import { modelsModel } from "./models";
import { overviewModel } from "./overview";
import { projectsModel } from "./projects";
import { sessionModel, sessionsModel } from "./sessions";
import { settingsModel } from "./settings";

async function modelFor(pathname: string, params: URLSearchParams): Promise<Pick<PageResult, "page" | "model">> {
  const filters = { ...parseFilters(params), fresh: false };
  const [first = "", tool, id, ...rest] = pathname.split("/").slice(1);
  if (first === "sessions" && tool && id && !rest.length) {
    const model = isToolId(tool) ? await sessionModel(filters, tool, safeDecode(id)) : null;
    return model ? { page: "session", model } : { page: "not-found", model: null };
  }
  if (tool === undefined) {
    switch (first) {
      case "":
        return { page: "overview", model: await overviewModel(filters) };
      case "sessions":
        return { page: "sessions", model: await sessionsModel(filters) };
      case "models":
        return { page: "models", model: await modelsModel(filters) };
      case "projects":
        return { page: "projects", model: await projectsModel(filters) };
      case "blocks":
        return { page: "blocks", model: await blocksModel(filters) };
      case "settings":
        return { page: "settings", model: await settingsModel() };
    }
  }
  return { page: "not-found", model: null };
}

/** Everything a page shows, computed from the logs for the URL's filters. */
export async function pageResult(pathname: string, params: URLSearchParams, fresh = false): Promise<PageResult> {
  if (fresh || parseFilters(params).fresh) clearUsageCache();
  const { page, model } = await modelFor(pathname, params);
  return { page, model, sources: await getSourcesSummary(), checking: Boolean(model && "checking" in model && model.checking) } as PageResult;
}
