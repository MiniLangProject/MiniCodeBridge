import { codexOperation } from "./codex.mjs";
export { deviceServices, executeCodex, codexActivity, codexEnvironmentLabel } from "./codex.mjs";
/**
 * Small, explicit adapters for the OpenCode v1 and v2 HTTP contracts.
 * The bridge retains original IDs. It never creates an independent chat store.
 * V2 reference: https://opencode.ai/docs/openapi.json (checked 2026-12-07).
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

export function sessionInfo(value, expectedID) {
  const item = unwrap(value);
  if (!item || typeof item !== "object" || typeof item.id !== "string") {
    throw new Error("OpenCode did not return a session ID.");
  }
  if (expectedID !== undefined && item.id !== expectedID) {
    throw new Error("OpenCode returned a different conversation than requested.");
  }
  return {
    ...item,
    title: item.title || "Untitled conversation",
    directory: item.directory || item.location?.directory || "",
    archived: Boolean(item.archived || item.time?.archived),
  };
}

/** Sidebar membership uses ancestry, never titles or independent fork metadata. */
export function isMainSession(session) {
  return Boolean(session && !session.parentID && !session.parentId && !session._codexIsChild);
}

/** A complete, validated status map; omission is interpreted only by its scope. */
export function sessionActivitySnapshot(version, payload) {
  const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
  if (version !== 1 && version !== 2) throw new Error("Unsupported OpenCode activity version.");
  if (!record(payload) || (version === 2 && (!Object.hasOwn(payload, "data") || Object.keys(payload).some(key => key !== "data")))) {
    throw new Error("OpenCode returned an unsupported activity snapshot.");
  }
  const data = version === 2 ? payload.data : payload;
  if (!record(data)) throw new Error("OpenCode returned an unsupported activity snapshot.");
  const entries = Object.entries(data);
  if (entries.length > 10000) throw new Error("OpenCode returned too many activity records.");
  const statuses = new Map();
  for (const [id, value] of entries) {
    if (!/^ses[A-Za-z0-9_-]{0,125}$/.test(id) || !record(value)) {
      throw new Error("OpenCode returned an invalid activity record.");
    }
    if (version === 2) {
      if (value.type !== "running" || Object.keys(value).some(key => key !== "type")) {
        throw new Error("OpenCode returned an unsupported active-session state.");
      }
      statuses.set(id, { type: "busy" });
    } else {
      if (!["idle", "busy", "retry"].includes(value.type)
          || Object.keys(value).some(key => !["type", "attempt", "message", "next"].includes(key))
          || (Object.hasOwn(value, "attempt") && (!Number.isSafeInteger(value.attempt) || value.attempt < 0))
          || (Object.hasOwn(value, "message") && typeof value.message !== "string")
          || (Object.hasOwn(value, "next") && (!Number.isFinite(value.next) || value.next < 0))) {
        throw new Error("OpenCode returned an unsupported session status.");
      }
      // Retry details can contain provider errors; the sidebar needs only type.
      statuses.set(id, { type: value.type });
    }
  }
  return statuses;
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
    ...(entry?.codex ? { service: "codex" } : {}),
  };
}

/** Use catalog IDs, not the upstream modelID of a v2 model alias. */
export function modelReference(version, value) {
  if (!value || typeof value !== "object") return null;
  const providerID = value.providerID;
  const id = version === 1 ? value.modelID || value.id : value.id;
  if (typeof providerID !== "string" || !providerID || typeof id !== "string" || !id) return null;
  return { id, providerID, ...(typeof value.variant === "string" && value.variant ? { variant: value.variant } : {}) };
}

/** Stable and unambiguous even for catalog IDs containing slashes. */
export function modelKey(value) {
  return value ? JSON.stringify([value.providerID, value.id, value.variant || ""]) : "";
}

/** The native connector projects catalogs to these fields before relaying them. */
export function modelCatalog(version, payload) {
  const data = unwrap(payload);
  let candidates;
  if (Array.isArray(data)) {
    candidates = data;
  } else if (version === 1 && data && Array.isArray(data.all) && Array.isArray(data.connected)) {
    const connected = new Set(data.connected);
    candidates = data.all.filter((provider) => connected.has(provider.id)).flatMap((provider) =>
      Object.entries(provider.models || {}).map(([id, model]) => ({ ...model, id: model.id || id, providerID: provider.id })));
  } else {
    throw new Error("OpenCode returned an unsupported model catalog. Update the local connector.");
  }
  const seen = new Set();
  const models = [];
  for (const value of candidates) {
    // Both native projections use {id, providerID}; never use the v2 upstream alias.
    const ref = modelReference(2, value);
    if (!ref || value.enabled === false || (value.type && value.type !== "chat")) continue;
    const key = modelKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    const variants = Array.isArray(value.variants)
      ? value.variants.map((item) => typeof item === "string" ? item : item?.id)
      : Object.keys(value.variants || {});
    models.push({
      ...ref,
      key,
      name: typeof value.name === "string" && value.name ? value.name : ref.id,
      enabled: true,
      variants: [...new Set(variants.filter((id) => typeof id === "string" && id))],
    });
  }
  return models;
}

/** Session state is authoritative in v2; v1 exposes the last used model in messages. */
export function sessionModel(version, session, messages = []) {
  const info = unwrap(session);
  const saved = modelReference(version, info?.model);
  if (saved) return saved;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const source = messages[index]?.source || messages[index];
    const record = source?.info || source;
    const model = modelReference(version, record?.model) || (version === 1 ? modelReference(1, record) : null);
    if (model) return version === 1 && typeof record?.variant === "string" && record.variant ? { ...model, variant: record.variant } : model;
  }
  return null;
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
  if (version === 3) return codexOperation(action, options);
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
    case "activity":
      if (!modern && (typeof options.directory !== "string" || !options.directory)) {
        throw new Error("A project directory is required to read session activity.");
      }
      return { method: "GET", path: modern ? base + "/active" : scoped(base + "/status"), body: null };
    case "models":
      return { method: "GET", path: modern ? query("/api/model", { "location[directory]": options.directory }) : scoped("/provider"), body: null };
    case "session":
      if (!id) throw new Error("No conversation selected.");
      return { method: "GET", path: scoped(base + "/" + id), body: null };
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
    case "rename":
      if (!id) throw new Error("No conversation selected.");
      if (typeof options.title !== "string" || !options.title.trim() || new TextEncoder().encode(options.title).length > 4096 || /[\u0000-\u001f\u007f]/.test(options.title)) {
        throw new Error("Enter a conversation title of at most 4096 UTF-8 bytes without control characters.");
      }
      return { method: "PATCH", path: scoped(base + "/" + id), body: JSON.stringify({ title: options.title }) };
    case "delete":
      if (!id) throw new Error("No conversation selected.");
      return { method: "DELETE", path: scoped(base + "/" + id), body: null };
    case "message": {
      // One original message, so its own attachment data can be shown on
      // request. The identifier syntax matches the connector's allowlist.
      if (!id) throw new Error("No conversation selected.");
      if (typeof options.messageID !== "string" || !/^msg_[A-Za-z0-9_-]{1,124}$/.test(options.messageID)) {
        throw new Error("No original message selected.");
      }
      return { method: "GET", path: scoped(base + "/" + id + "/message/" + options.messageID), body: null };
    }
    case "model": {
      if (!id) throw new Error("No conversation selected.");
      if (!modern) throw new Error("OpenCode v1 selects the model with the next message.");
      const model = modelReference(2, options.model);
      if (!model) throw new Error("Select an available model first.");
      return { method: "POST", path: base + "/" + id + "/model", body: JSON.stringify({ model }) };
    }
    case "prompt":
      if (!id || !options.text?.trim()) throw new Error("Enter a message first.");
      return {
        method: "POST",
        path: scoped(base + "/" + id + (modern ? "/prompt" : "/prompt_async")),
        body: JSON.stringify(modern
          ? { text: options.text, ...(options.messageID ? { id: options.messageID } : {}) }
          : {
              parts: [{ type: "text", text: options.text }],
              ...(options.model ? { model: { providerID: options.model.providerID, modelID: options.model.id } } : {}),
              ...(options.model?.variant ? { variant: options.model.variant } : {}),
            }),
      };
    case "abort":
      if (!id) throw new Error("No conversation selected.");
      return { method: "POST", path: modern ? base + "/" + id + "/interrupt?resume=false" : scoped(base + "/" + id + "/abort"), body: null };
    default:
      throw new Error("Unsupported OpenCode action.");
  }
}
