import { usagePricing, type CacheEfficiency, type ModelBreakdown, type ModelPricing, type TokenTotals, type ToolId } from "@clausage/core";
import type { Filters } from "@/lib/filters";
import { cacheEfficiencyFor, getUsage, lookupPricing, reportFrom } from "../data";

export interface ModelRow extends TokenTotals {
  key: string;
  label: string;
  tools: ToolId[];
  costUnknown?: boolean;
  breakdown: ModelBreakdown[];
  /** list prices for each breakdown entry; null when none is known */
  prices: Array<ModelPricing | null>;
}

export interface ModelsModel {
  filters: Filters;
  totals: TokenTotals;
  rows: ModelRow[];
  cache: { rows: CacheEfficiency[]; total?: CacheEfficiency };
}

export async function modelsModel(filters: Filters): Promise<ModelsModel> {
  const data = await getUsage(filters);
  const report = reportFrom(data, "models", filters);
  return {
    filters,
    totals: report.totals,
    rows: report.rows.map(({ meta, models, ...row }): ModelRow => {
      void models;
      return {
        ...row,
        costUnknown: meta?.costUnknown ? true : undefined,
        prices: row.breakdown.map((part) => {
          const base = lookupPricing(data, row.key, part.tool);
          return base && (usagePricing(base, row.key, part.speed) ?? null);
        }),
      };
    }),
    cache: { rows: cacheEfficiencyFor(data, "model"), total: cacheEfficiencyFor(data, "total")[0] },
  };
}
