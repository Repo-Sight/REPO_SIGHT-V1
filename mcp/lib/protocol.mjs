  // mcp/lib/protocol.mjs
//
// Just enough of the Model Context Protocol for a tools-only stdio server: JSON-RPC 2.0, one
// message per line, `initialize`, `ping`, `tools/list`, `tools/call`. No dependency: the surface is
// small and stable, and the repository's rule is to add none without a reason. Pure apart from
// serveStdio(), which owns the streams.
//
// stdout carries protocol messages ONLY; anything else goes to stderr.
export const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

const ERR = { parse: -32700, request: -32600, method: -32601, params: -32602, internal: -32603 };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * tools: { list(): [{ name, description, inputSchema, annotations? }], call(name, args): Promise<{ text, isError? }> | throws ToolNotFound }
 * -> async handle(message) -> response object, or null for a notification.
 */
export function createHandler({ tools, name, version }) {
  const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  return async function handle(msg) {
    if (!isObj(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return fail(isObj(msg) && "id" in msg ? msg.id : null, ERR.request, "Invalid request.");
    }
    const hasId = "id" in msg && msg.id !== null && (typeof msg.id === "string" || typeof msg.id === "number");
    if (!hasId) return null; // a notification (e.g. notifications/initialized): never answered
    const id = msg.id;
    try {
      switch (msg.method) {
        case "initialize": {
          const asked = msg.params?.protocolVersion;
          return reply(id, {
            protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name, version },
          });
        }
        case "ping":
          return reply(id, {});
        case "tools/list":
          return reply(id, { tools: tools.list() });
        case "tools/call": {
          const p = msg.params;
          if (!isObj(p) || typeof p.name !== "string") return fail(id, ERR.params, "tools/call needs a tool name.");
          if (p.arguments !== undefined && !isObj(p.arguments)) return fail(id, ERR.params, "Tool arguments must be an object.");
          if (!tools.list().some((t) => t.name === p.name)) return fail(id, ERR.params, `Unknown tool: ${p.name.slice(0, 60)}`);
          const out = await tools.call(p.name, p.arguments ?? {});
          return reply(id, { content: [{ type: "text", text: out.text }], isError: Boolean(out.isError) });
        }
        default:
          return fail(id, ERR.method, `Method not found: ${msg.method.slice(0, 60)}`);
      }
    } catch (err) {
      console.error("repo-sight-mcp: internal error:", err?.message ?? err);
      return fail(id, ERR.internal, "Internal error.");
    }
  };
}

/** Reads newline-delimited JSON from `input`, answers on `output`, one message at a time. */
export function serveStdio({ handle, input, output, log = () => {} }) {
  let buf = "";
  let chain = Promise.resolve();
  let dropping = false;
  const send = (obj) => output.write(`${JSON.stringify(obj)}\n`);

  const onLine = (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: ERR.parse, message: "Parse error." } });
        return;
      }
      const res = await handle(msg);
      if (res) send(res);
    }).catch((err) => log(`repo-sight-mcp: ${err?.message ?? err}`));
  };

  return new Promise((resolveDone) => {
    input.setEncoding?.("utf8");
    input.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (dropping) { dropping = false; continue; } // the tail of an oversized line
        onLine(line);
      }
      if (Buffer.byteLength(buf, "utf8") > MAX_LINE_BYTES) {
        buf = "";
        dropping = true;
        send({ jsonrpc: "2.0", id: null, error: { code: ERR.request, message: "Message too large." } });
      }
    });
    input.on("end", () => { chain.then(() => resolveDone()); });
  });
}
