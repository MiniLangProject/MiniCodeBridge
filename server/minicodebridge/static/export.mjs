import { collectionPage, operation, unwrap } from "./opencode.mjs";

// A browser download is constructed only after every page has been collected.
// Refuse an oversized result explicitly; never label a truncated file complete.
export const MAX_EXPORT_BYTES = 128 * 1024 * 1024;
export const MAX_EXPORT_PAGES = 10000;

function abortIfNeeded(signal) {
  if (signal?.aborted) throw new DOMException("Export cancelled.", "AbortError");
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function originalSession(payload, expectedID) {
  const session = payload?._codex || unwrap(payload);
  if (!session || typeof session !== "object" || Array.isArray(session) || session.id !== expectedID) {
    throw new Error("OpenCode returned an invalid session for export.");
  }
  return session;
}

function originalID(value) {
  const id = value?.info?.id ?? value?.item?.id ?? value?.id;
  return typeof id === "string" && id ? id : null;
}

function stableJSON(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJSON).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + stableJSON(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

/**
 * Read the complete selected conversation, independently of visible UI pages.
 * `read` uses the ordinary authenticated device relay; no credentials are part
 * of the resulting document. Original OpenCode records remain unmodified.
 */
export async function collectConversationExport({
  version, sessionID, directory, project, device, read, signal,
  onProgress = () => {}, now = () => new Date(), maxBytes = MAX_EXPORT_BYTES, maxPages = MAX_EXPORT_PAGES,
}) {
  if (version !== 1 && version !== 2 && version !== 3) throw new Error("Select a connected OpenCode instance first.");
  if (typeof sessionID !== "string" || !sessionID) throw new Error("No conversation selected.");
  if (typeof read !== "function") throw new TypeError("A conversation reader is required.");
  if (!Number.isFinite(maxBytes) || maxBytes < 1) throw new TypeError("Invalid export size bound.");
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new TypeError("Invalid export page bound.");
  const startedAt = new Date(now()).toISOString();
  const projectSnapshot = project == null ? null : copy(project);
  const sourceDevice = device ? {
    id: device.id, name: device.name, platform: device.platform,
    connector_version: device.version,
  } : null;
  const request = async (action, options = {}) => {
    abortIfNeeded(signal);
    const response = await read(operation(version, action, { sessionID, directory, ...options }));
    abortIfNeeded(signal);
    return response;
  };
  let bytes = 0;
  const account = (value) => {
    bytes += new TextEncoder().encode(JSON.stringify(value)).length;
    if (bytes > maxBytes) throw new Error("The conversation is too large to export in this browser.");
  };
  account(projectSnapshot);
  account(sourceDevice);
  const firstSession = copy(originalSession(await request("session"), sessionID));
  account(firstSession);
  // Session-specific directories can differ from their project's worktree.
  directory = firstSession.location?.directory || firstSession.directory || directory;
  const messages = [];
  const seenIDs = new Set();
  const seenCursors = new Set();
  let cursor = null, pages = 0, duplicates = 0;
  onProgress({ messages: 0, pages: 0 });
  do {
    if (pages >= maxPages) throw new Error("The conversation is too large to export in this browser.");
    const page = collectionPage(await request("messages", { cursor }));
    pages += 1;
    for (const value of page.items) {
      const raw = version === 3 ? value.codex?.entry || value : value;
      const id = originalID(raw);
      // An overlapping page must not create duplicate response/token records.
      // The first observation wins; anonymous records are retained verbatim.
      if (id && seenIDs.has(id)) { duplicates += 1; continue; }
      account(raw);
      messages.push(copy(raw));
      if (id) seenIDs.add(id);
    }
    onProgress({ messages: messages.length, pages });
    cursor = page.next;
    if (cursor != null && typeof cursor !== "string") throw new Error("OpenCode returned an invalid message cursor.");
    if (!cursor) break;
    account(cursor);
    if (version === 1) throw new Error("This OpenCode version returned pagination that cannot be exported completely.");
    if (seenCursors.has(cursor)) throw new Error("OpenCode returned a repeated pagination cursor.");
    seenCursors.add(cursor);
  } while (cursor);
  const finalSession = copy(originalSession(await request("session"), sessionID));
  account(finalSession);
  // V2 pages are newest first; preserving their order also handles identical
  // timestamps. Legacy arrays already arrive in chronological source order.
  if (version !== 1) messages.reverse();
  abortIfNeeded(signal);
  return {
    format: "minicodebridge.conversation",
    schema_version: 1,
    source: {
      application: "MiniCodeBridge",
      ...(version === 3 ? { service: "codex", protocol: "codex-app-server" } : { opencode_api_version: version }),
      device: sourceDevice,
      project: projectSnapshot,
    },
    snapshot: {
      started_at: startedAt,
      completed_at: new Date(now()).toISOString(),
      consistency: "best-effort",
      all_message_pages_collected: true,
      message_order: "oldest-first",
      message_count: messages.length,
      page_count: pages,
      overlapping_records_removed: duplicates,
      session_metadata_changed: stableJSON(firstSession) !== stableJSON(finalSession),
      scope: "selected-session",
      descendant_sessions_included: false,
      attachment_content: version === 3 ? "as-returned-by-codex-no-external-files-fetched" : "as-returned-by-opencode-no-external-files-fetched",
    },
    session: finalSession,
    session_at_start: firstSession,
    messages,
  };
}

export function conversationExportFilename(document) {
  const id = String(document.session?.id || "conversation").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100);
  const time = String(document.snapshot?.completed_at || "").replace(/[^0-9TZ]/g, "");
  return "minicodebridge-" + id + (time ? "-" + time : "") + ".json";
}

/** Trigger a local UTF-8 JSON download after the completed read; no upload. */
export function downloadConversationExport(document, {
  browserDocument = globalThis.document, urls = globalThis.URL, maxBytes = MAX_EXPORT_BYTES,
} = {}) {
  const blob = new Blob([JSON.stringify(document, null, 2), "\n"], { type: "application/json;charset=utf-8" });
  if (blob.size > maxBytes) throw new Error("The conversation is too large to export in this browser.");
  const url = urls.createObjectURL(blob);
  const link = browserDocument.createElement("a");
  link.href = url;
  link.download = conversationExportFilename(document);
  link.hidden = true;
  try {
    browserDocument.body.append(link);
    link.click();
  } finally {
    link.remove();
    // Firefox needs the object URL to outlive the click dispatch.
    setTimeout(() => urls.revokeObjectURL(url), 60000);
  }
  return { filename: link.download, bytes: blob.size };
}
