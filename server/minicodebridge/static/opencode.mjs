/**
 * Small, explicit adapters for the OpenCode v1 and v2 HTTP contracts.
 * The bridge retains original IDs. It never creates an independent chat store.
 * V2 reference: https://opencode.ai/docs/openapi.json (checked 2026-12-06).
 */

export function projectDirectory(project) {
  return project?.canonical || project?.worktree || project?.directory || project?.path || "";
}

export function projectName(project) {
  if (project?.name) return project.name;
  const directory = projectDirectory(project).replace(/[\\/]+$/, "");
  return directory.split(/[\\/]/).filter(Boolean).pop() || project?.id || "Unnamed project";
}

export function unwrap(payload) {
  if (payload && !Array.isArray(payload) && Object.hasOwn(payload, "data")) return payload.data;
  return payload;
}

/** Throw for an unsupported response instead of claiming the collection is empty. */
export function collectionPage(payload) {
  if (Array.isArray(payload)) return { items: payload, next: null, previous: null };
  if (!payload || typeof payload !== "object") throw new Error("OpenCode returned an unsupported collection format.");
  let items;
  for (const key of ["data", "items", "sessions", "messages", "projects"]) {
    if (Array.isArray(payload[key])) {
      items = payload[key];
      break;
    }
  }
  if (!items) throw new Error("This OpenCode collection format is not supported by this connector version.");
  return { items, next: payload.cursor?.next ?? null, previous: payload.cursor?.previous ?? null };
}

export function sessionInfo(value) {
  const item = unwrap(value);
  if (!item || typeof item !== "object" || typeof item.id !== "string") {
    throw new Error("OpenCode did not return a session ID.");
  }
  return {
    ...item,
    title: item.title || "Untitled conversation",
    directory: item.directory || item.location?.directory || "",
    archived: Boolean(item.archived || item.time?.archived),
  };
}

export function milliseconds(value) {
  if (typeof value === "number") return value < 100000000000 ? value * 1000 : value;
  if (typeof value === "string") {
    if (/^\d+(\.\d+)?$/.test(value)) return milliseconds(Number(value));
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

export function messageInfo(entry, index = 0) {
  const info = entry?.info || entry || {};
  const role = info.role || info.type || "event";
  let parts = Array.isArray(entry?.parts) ? entry.parts : Array.isArray(info.content) ? info.content : [];
  if (!parts.length && typeof info.text === "string") parts = [{ type: "text", text: info.text }];
  if (!parts.length && typeof info.summary === "string") parts = [{ type: "text", text: info.summary }];
  return {
    id: info.id || "unidentified-" + index,
    role,
    time: milliseconds(info.time?.created || info.createdAt || 0),
    parts,
    source: entry,
  };
}

function query(path, values) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const suffix = params.toString();
  return path + (suffix ? "?" + suffix : "");
}

export function operation(version, action, options = {}) {
  if (version !== 1 && version !== 2) throw new Error("Select a connected OpenCode instance first.");
  const modern = version === 2;
  const prefix = modern ? "/api" : "";
  const base = prefix + "/session";
  const id = options.sessionID ? encodeURIComponent(options.sessionID) : "";
  const scoped = (path) => modern ? path : query(path, { directory: options.directory });
  let path;
  switch (action) {
    case "projects":
      return { method: "GET", path: modern ? "/api/project?archived=true" : "/project", body: null };
    case "sessions":
      path = modern
        ? query(base, options.cursor ? { cursor: options.cursor, limit: 50 } : { project: options.projectID, order: "desc", limit: 50 })
        : scoped(base);
      return { method: "GET", path, body: null };
    case "messages":
      if (!id) throw new Error("No conversation selected.");
      path = modern
        ? query(base + "/" + id + "/message", options.cursor ? { cursor: options.cursor, limit: 50 } : { order: "desc", limit: 50 })
        : scoped(base + "/" + id + "/message");
      return { method: "GET", path, body: null };
    case "create": {
      const body = {};
      if (options.title) body.title = options.title;
      if (modern && options.directory) body.location = { directory: options.directory };
      return { method: "POST", path: scoped(base), body: JSON.stringify(body) };
    }
    case "prompt":
      if (!id || !options.text?.trim()) throw new Error("Enter a message first.");
      return {
        method: "POST",
        path: scoped(base + "/" + id + (modern ? "/prompt" : "/prompt_async")),
        body: JSON.stringify(modern
          ? { text: options.text, ...(options.messageID ? { id: options.messageID } : {}) }
          : { parts: [{ type: "text", text: options.text }] }),
      };
    case "abort":
      if (!id) throw new Error("No conversation selected.");
      return { method: "POST", path: modern ? base + "/" + id + "/interrupt?resume=false" : scoped(base + "/" + id + "/abort"), body: null };
    default:
      throw new Error("Unsupported OpenCode action.");
  }
}
