import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { VERSION } from "../version.js";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "..", "..");

test("stdio and HTTP entrypoints support --version and --help cleanly without starting transports", async () => {
  for (const bin of ["dist/index.js", "dist/sse.js"]) {
    const ver = await execFileAsync(process.execPath, [path.join(ROOT, bin), "--version"], {
      timeout: 5_000,
    });
    assert.equal(ver.stdout.trim(), VERSION);
    assert.equal(ver.stderr, "");

    const help = await execFileAsync(process.execPath, [path.join(ROOT, bin), "--help"], {
      timeout: 5_000,
    });
    assert.match(help.stdout, /Usage:/);
    assert.match(help.stdout, /Norma MCP/);
    assert.equal(help.stdout.toLowerCase().includes("audio"), false);
  }
});
