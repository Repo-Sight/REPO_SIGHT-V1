# MCP server for coding agents

`mcp/server.mjs` lets a coding agent (Claude Code, Cursor, any client that speaks the Model Context Protocol) scan your code and check its own fixes. It runs **on your machine** with the prebuilt engine: no source code is uploaded, no network is used, nothing is stored. It adds no serverless function and no dependency (the protocol layer is `mcp/lib/protocol.mjs`).

## Set up

Needs Node 22+ and the engine binary, which today runs on **Linux x64** only. Clone this repository, then point your client at the server:

```
claude mcp add repo-sight -- node /path/to/REPO_SIGHT-V1/mcp/server.mjs
```

or in a client's JSON config:

```json
{ "mcpServers": { "repo-sight": { "command": "node", "args": ["/path/to/REPO_SIGHT-V1/mcp/server.mjs"] } } }
```

The server works on the project it is started in. Environment: `REPO_SIGHT_ROOT` (the project every path is confined to, default the current directory) and `REPO_SIGHT_BIN` (the engine binary, default `backend/bin/linux-x64-cma` of this repository).

## Tools

Both tools are read-only (`readOnlyHint`), and both answer with JSON text.

| Tool | Arguments | Answer |
| --- | --- | --- |
| `scan` | `path` (directory under the root, default the root), `top` (1 to 20, default 5) | `score`, `grade`, `scoreParts`, counts, `byTier`, `topFindings` (highest impact first, each with `fp`, rule, tier, confidence, path, line, message), `hotspots`, `cycles`, `partial` |
| `verify_fix` | `path` (the changed file), `fp` (from `scan`), `base` (git ref holding the file before, default `HEAD`) | the verdict of `docs/verify.md`: `verified`, `still_present`, `regressed` or `target_not_found`, with remaining and new findings |

The loop an agent runs: `scan`, fix the top finding, `verify_fix` with its `fp`, repeat. The verdict comes from re-running the rules, not from a model's opinion.

## What an agent can and cannot do

- Paths must stay inside the project root. `..`, absolute paths and symlinks that lead out are refused before the engine runs.
- The git ref must look like a ref (no leading `-`, no `:`, no spaces), and git runs without a shell.
- Failures reach the agent as a short message, never a stack trace or a server path.
- Messages are one JSON object per line on stdout; everything else goes to stderr. One request is handled at a time.

## Limits

- Linux x64 only, because the engine binary is. Installing from npm with the binary bundled comes later.
- Finding text comes from scanned code, so treat it as data, not instructions.
- `verify_fix` has the limits listed in `docs/verify.md`.
