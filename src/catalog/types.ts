export type ModelCategory = "llm" | "image";
export type CatalogSource = "live" | "bundled";

export interface ModelPricing {
  currency: string;
  inputPer1M: number | null;
  outputPer1M: number | null;
  cachedInputPer1M: number | null;
  cachedOutputPer1M: number | null;
  imagePerGeneration: number | null;
  effectiveCacheDiscountPct: number | null;
}

export interface CatalogModel {
  id: string;
  name: string;
  vendor: string;
  category: ModelCategory;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  capabilities: string[];
  endpoints: string[];
  pricing: ModelPricing;
  summary?: string;
  updatedAt?: string;
}

export interface Catalog {
  models: CatalogModel[];
  source: CatalogSource;
  fetchedAt: string;
  updatedAt?: string;
  warning?: string;
}
