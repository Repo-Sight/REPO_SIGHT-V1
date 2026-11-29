import { ApiError } from "./api";
import { authHeaders, getSupabase } from "./supabase";

/** Repositories one user may watch. Must equal MAX_WATCHES_PER_USER in api/_lib/watch.js (scripts/watch.test.mjs checks). */
export const MAX_WATCHES = 5;

/** The repos ("owner/name", lower case) the signed-in user gets email alerts for. Row Level Security limits the rows to the user's own. */
export async function listWatches(): Promise<string[]> {
  const sb = await getSupabase();
  const { data, error } = await sb.from("repo_watches").select("repo_key");
  if (error) throw error;
  return (data ?? []).map((r) => String((r as { repo_key: unknown }).repo_key));
}

async function call(method: "POST" | "DELETE", url: string, body?: Record<string, string>): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(await authHeaders()) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError("Could not reach REPO-SIGHT. Check your connection and try again.", 0);
  }
  if (res.ok) return;
  let message = `Could not update email alerts (HTTP ${res.status}).`;
  try {
    const data: unknown = await res.json();
    const msg = data && typeof data === "object" ? (data as Record<string, unknown>).error : null;
    if (typeof msg === "string" && msg) message = msg;
  } catch {
    // keep the generic message
  }
  throw new ApiError(message, res.status);
}

/** Start email alerts and the weekly digest for a public repo ("owner/name"). */
export const watchRepo = (repoKey: string): Promise<void> => call("POST", "/api/scans/watch", { repo: repoKey });

export const unwatchRepo = (repoKey: string): Promise<void> => call("DELETE", `/api/scans/watch?repo=${encodeURIComponent(repoKey)}`);
