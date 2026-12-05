#!/usr/bin/env node
/**
 * Release preflight check for @normahub/mcp-server.
 * Validates package.json, server.json (2025-12-11 schema shape), runtime VERSION,
 * build outputs, README assets, and absence of legacy audio/video artifacts.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];

function check(condition, message) {
  if (!condition) problems.push(message);
}

function collectJsFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".js") &&
      !full.includes(`${path.sep}tests${path.sep}`)
    ) {
      results.push(full);
    }
  }
  return results;
}

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const serverJsonPath = path.join(root, "server.json");
check(existsSync(serverJsonPath), "server.json is missing.");
const serverJson = existsSync(serverJsonPath)
  ? JSON.parse(readFileSync(serverJsonPath, "utf8"))
  : {};

check(
  typeof serverJson.$schema === "string" &&
    serverJson.$schema.includes("2025-12-11/server.schema.json"),
  `server.json $schema must target 2025-12-11/server.schema.json (got ${serverJson.$schema}).`,
);
check(
  typeof pkg.mcpName === "string" && pkg.mcpName.includes("/"),
  "package.json mcpName is invalid.",
);
check(
  pkg.mcpName === serverJson.name,
  `package.json mcpName (${pkg.mcpName}) != server.json name (${serverJson.name}).`,
);
check(
  pkg.version === serverJson.version,
  `package.json version (${pkg.version}) != server.json version (${serverJson.version}).`,
);
check(
  typeof serverJson.title === "string" && serverJson.title.length > 0,
  "server.json title is missing.",
);
check(
  typeof serverJson.description === "string" &&
    serverJson.description.length > 0 &&
    serverJson.description.length <= 100,
  `server.json description must be 1..100 characters (got ${serverJson.description?.length ?? 0}).`,
);
check(
  Array.isArray(serverJson.icons) && serverJson.icons.length > 0,
  "server.json icons array is missing.",
);

const packages = Array.isArray(serverJson.packages) ? serverJson.packages : [];
const npmPkg = packages.find((p) => p.registryType === "npm");
const ociPkg = packages.find((p) => p.registryType === "oci");

check(
  npmPkg?.identifier === pkg.name,
  `server.json npm identifier (${npmPkg?.identifier}) != ${pkg.name}.`,
);
check(
  npmPkg?.version === pkg.version,
  `server.json npm version (${npmPkg?.version}) != ${pkg.version}.`,
);
check(
  npmPkg?.transport?.type === "stdio",
  "server.json npm package must declare transport.type = stdio.",
);
check(
  ociPkg?.identifier === `ghcr.io/normahubcc/mcp-server:${pkg.version}`,
  `server.json oci identifier must end with :${pkg.version} (got ${ociPkg?.identifier}).`,
);
check(
  ociPkg?.transport?.type === "streamable-http",
  "server.json oci package must declare transport.type = streamable-http.",
);

for (const entry of packages) {
  for (const envVar of entry.environmentVariables ?? []) {
    check(
      /^[A-Z][A-Z0-9_]*$/.test(envVar.name),
      `Invalid env var name in server.json: ${envVar.name}`,
    );
  }
}

const serverJsonText = JSON.stringify(serverJson).toLowerCase();
check(
  !serverJsonText.includes("audio") && !serverJsonText.includes("video"),
  "server.json must not reference audio or video capabilities.",
);

const { VERSION } = await import(pathToFileURL(path.join(root, "dist", "version.js")).href);
check(
  pkg.version === VERSION,
  `Runtime VERSION (${VERSION}) != package.json version (${pkg.version}).`,
);

for (const requiredFile of [
  "dist/index.js",
  "dist/sse.js",
  "dist/server.js",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
]) {
  check(
    existsSync(path.join(root, requiredFile)),
    `Missing required release artifact: ${requiredFile}`,
  );
}

const readme = readFileSync(path.join(root, "README.md"), "utf8");
check(
  readme.includes(
    "https://raw.githubusercontent.com/normahubcc/mcp-server-normahub/main/docs/assets/hero-dark.svg",
  ),
  "README.md must use raw GitHub HTTPS URLs for banner assets so npmjs.com renders them.",
);
check(
  !readme.includes("./docs/") && !readme.includes('"docs/'),
  "README.md must use HTTPS raw asset URLs (relative docs/ links fail on npmjs.com).",
);

for (const jsFile of collectJsFiles(path.join(root, "dist"))) {
  const contents = readFileSync(jsFile, "utf8");
  check(
    !contents.includes("transcribe_audio") && !contents.includes("generate_video"),
    `Legacy audio/video symbol leaked into ${path.relative(root, jsFile)}.`,
  );
}

if (problems.length > 0) {
  console.error("Release preflight failed:");
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}

console.log(`Release preflight OK: ${pkg.name}@${pkg.version} (${pkg.mcpName})`);
