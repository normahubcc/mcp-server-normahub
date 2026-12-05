#!/usr/bin/env node
/**
 * Regenerates src/catalog/snapshot.ts from the live public NormaHub catalog
 * using the canonical normalization logic in dist/catalog/normalize.js.
 */

import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const normalizePath = path.join(root, "dist", "catalog", "normalize.js");

if (!existsSync(normalizePath)) {
  console.error("dist/catalog/normalize.js not found. Run `npm run build` first.");
  process.exit(1);
}

const { normalizeLivePayload } = await import(pathToFileURL(normalizePath).href);
const catalogUrl =
  process.env.NORMAHUB_CATALOG_URL?.trim() || "https://api.normahub.cc/api/v1/public/models";

const response = await fetch(catalogUrl, {
  headers: { Accept: "application/json" },
  signal: AbortSignal.timeout(15_000),
});

if (!response.ok) {
  console.error(`Failed to fetch catalog (${response.status} ${response.statusText})`);
  process.exit(1);
}

const payload = await response.json();
const { models, updatedAt } = normalizeLivePayload(payload);
const snapshotDate = updatedAt ?? new Date().toISOString();

const output = [
  'import type { CatalogModel } from "./types.js";',
  "",
  `export const BUNDLED_SNAPSHOT_DATE = ${JSON.stringify(snapshotDate)};`,
  "",
  `export const BUNDLED_MODELS: readonly CatalogModel[] = ${JSON.stringify(models, null, 2)};`,
  "",
].join("\n");

const targetPath = path.join(root, "src", "catalog", "snapshot.ts");
writeFileSync(targetPath, output, "utf8");
console.log(`Updated ${path.relative(root, targetPath)} with ${models.length} models.`);
