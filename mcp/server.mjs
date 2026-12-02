#!/usr/bin/env node
// mcp/server.mjs
//
// REPO-SIGHT as an MCP server over stdio, for coding agents (Claude Code, Cursor, and any client
// that speaks MCP). Two read-only tools: `scan` and `verify_fix`. The engine runs on this machine,
// so no source code leaves it. See docs/mcp.md.
//
//   node mcp/server.mjs
//
// Environment: REPO_SIGHT_ROOT  the project every path is confined to (default: the current directory)
//              REPO_SIGHT_BIN   the engine binary (default: backend/bin/linux-x64-cma in this repository)
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHandler, serveStdio } from "./lib/protocol.mjs";
import { createTools } from "./lib/tools.mjs";

export const SERVER_NAME = "repo-sight";
export const SERVER_VERSION = "1.0.0";

const HERE = dirname(fileURLToPath(import.meta.url));

export function build({ env = process.env, cwd = process.cwd() } = {}) {
  const tools = createTools({
    root: resolve(cwd, env.REPO_SIGHT_ROOT || "."),
    bin: env.REPO_SIGHT_BIN || join(HERE, "..", "backend", "bin", "linux-x64-cma"),
  });
  return createHandler({ tools, name: SERVER_NAME, version: SERVER_VERSION });
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isMain) {
  serveStdio({ handle: build(), input: process.stdin, output: process.stdout, log: (m) => console.error(m) }).then(() => process.exit(0));
}
