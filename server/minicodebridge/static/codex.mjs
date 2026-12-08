/** Codex app-server adapter. Native IDs and environment selection stay authoritative. */
const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = value => typeof value === "string";
const check = (condition, message = "Codex returned an unsupported response.") => { if (!condition) throw new Error(message); };
export const CODEX_ALL_PROJECTS = "__bridge_codex_all__";
export const CODEX_UNASSIGNED = "__bridge_codex_unassigned__";
export const CODEX_SOURCE_KINDS = ["cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"];
const MAX_PAGES = 10000, MAX_RECORDS = 10000;
export function deviceServices(device) {
  if (!device) return [];
  return Array.isArray(device.services) ? [...new Set(device.services.filter(value => value === "opencode" || value === "codex"))] : ["opencode"];
}
export function codexOperation(action, options = {}) { return { service: "codex", action, options: { ...options } }; }
export function codexRPC(method, params = {}) { return { service: "codex", method, params }; }
export function codexPage(result) {
  check(record(result) && Array.isArray(result.data));
  check(result.nextCursor == null || text(result.nextCursor), "Codex returned an invalid pagination cursor.");
  return { data: result.data, cursor: { next: result.nextCursor || null } };
}
export function codexProject(value) {
  check(record(value) && text(value.id) && value.id && text(value.name));
  const roots = Array.isArray(value.roots) ? value.roots.filter(root => record(root) && text(root.path)) : [];
  return { ...value, name: value.name || value.id, directory: roots[0]?.path || "", _codex: value };
}
export function codexSession(payload, expectedID) {
  const value = payload?._codex || payload?.thread || payload;
  check(record(value) && text(value.id) && value.id, "Codex did not return a conversation ID.");
  check(expectedID === undefined || value.id === expectedID, "Codex returned a different conversation than requested.");
  const spawn = value.source?.subAgent?.thread_spawn;
  const parent = value.parentThreadId || spawn?.parent_thread_id || null;
  const model = value.model || payload?.model;
  const providerID = value.modelProvider || payload?.modelProvider;
  return { ...value, title: value.name || value.preview?.slice(0, 140) || "Untitled conversation", directory: value.cwd || "",
    parentID: parent, time: { created: value.createdAt, updated: value.recencyAt || value.updatedAt },
    model: text(model) && text(providerID) ? { id: model, providerID, ...(value.reasoningEffort ? { variant: value.reasoningEffort } : {}) } : null,
    _codex: value, _codexIsChild: Boolean(parent || (record(value.source) && Object.hasOwn(value.source, "subAgent"))),
    _codexSampledAt: Date.now(), _codexEnvironments: value.environments ?? null, _codexDirectInput: value.canAcceptDirectInput !== false };
}
export function codexActivity(thread) {
  const status = thread?._codex?.status || thread?.status;
  if (status?.type === "active") return { type: status.activeFlags?.some(flag => flag === "waitingOnApproval" || flag === "waitingOnUserInput") ? "waiting" : "busy" };
  if (status?.type === "idle") return { type: "idle" };
  return { type: "unknown" };
}
export function codexEnvironmentLabel(session) {
  const env = session?._codexEnvironments;
  if (Array.isArray(env) && env.length) return env.map(value => value.environmentId).filter(text).join(", ");
  return "";
}
export function codexMessage(entry, index = 0) {
  check(record(entry) && record(entry.item) && text(entry.item.id) && text(entry.item.type), "Codex returned an unsupported history item.");
  const item = entry.item, type = item.type;
  let role = "assistant", parts = [];
  const state = item.status === "inProgress" ? "running" : ["failed", "declined"].includes(item.status) ? "error" : "completed";
  if (type === "userMessage") {
    role = "user";
    parts = (item.content || []).map(part => part.type === "text" ? { type: "text", text: part.text } : { type: "codex-input", source: part });
  } else if (type === "agentMessage") parts = [{ type: "text", text: item.text || "" }];
  else if (type === "reasoning") parts = [{ type: "reasoning", text: [...(Array.isArray(item.summary) ? item.summary : []), ...(Array.isArray(item.content) ? item.content : [])].join("\n\n") }];
  else if (type === "plan") parts = [{ type: "text", text: item.text || "" }];
  else if (type === "commandExecution") parts = [{ type: "tool", tool: "shell", callID: item.id, state: {
    status: state, input: { command: item.command, cwd: item.cwd }, output: item.aggregatedOutput || "", metadata: { exitCode: item.exitCode },
  }, original: item }];
  else if (type === "fileChange") parts = [{ type: "tool", tool: "apply_patch", callID: item.id, state: {
    status: state, input: { changes: item.changes }, output: (item.changes || []).map(value => value.diff || "").join("\n"),
  }, original: item }];
  else if (type === "mcpToolCall" || type === "dynamicToolCall") parts = [{ type: "tool", tool: [item.server, item.tool].filter(Boolean).join(" / ") || type, callID: item.id,
    state: { status: state, input: item.arguments || {}, output: item.result ?? item.contentItems ?? item.error ?? "" }, original: item }];
  else parts = [{ type: "codex-event", source: item }];
  if (entry.outputDeferred) parts.push({ type: "text", text: "Codex omitted saved output from this history response. Open the original item locally to inspect it." });
  return { info: { id: item.id, role, time: { created: entry.startedAtMs || entry.completedAtMs || 0, ...(entry.completedAtMs ? { completed: entry.completedAtMs } : {}) }, turnID: entry.turnId }, parts,
    codex: { entry, index } };
}
async function allPages(call, method, params = {}) {
  let cursor, pages = 0; const values = [], seen = new Set();
  do {
    check(++pages <= MAX_PAGES, "Codex returned too many pages.");
    const response = codexPage(await call(method, { ...params, limit: 100, ...(cursor ? { cursor } : {}) }));
    values.push(...response.data); check(values.length <= MAX_RECORDS, "Codex returned too many records to display completely.");
    cursor = response.cursor.next;
    check(!cursor || !seen.has(cursor), "Codex returned a repeated pagination cursor.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return values;
}
export async function executeCodex(command, call) {
  if (command.method) return call(command.method, command.params || {});
  const o = command.options || {};
  const id = () => { check(text(o.sessionID) && o.sessionID, "No conversation selected."); return o.sessionID; };
  switch (command.action) {
    case "projects": {
      const projects = (await allPages(call, "project/list", { sortKey: "position", sortDirection: "asc" })).map(codexProject);
      return { data: [{ id: CODEX_ALL_PROJECTS, name: "All Codex conversations", directory: "", _codexScope: "all" },
        ...projects, { id: CODEX_UNASSIGNED, name: "Without a project", directory: "", _codexScope: "unassigned" }] };
    }
    case "sessions": {
      const params = { limit: 50, sortDirection: "desc", sortKey: "updated_at", sourceKinds: CODEX_SOURCE_KINDS,
        modelProviders: [], currentAccountOnly: true, archived: Boolean(o.archived), ...(o.cursor ? { cursor: o.cursor } : {}) };
      if (o.projectID === CODEX_UNASSIGNED) params.projectId = null;
      else if (o.projectID && o.projectID !== CODEX_ALL_PROJECTS) params.projectId = o.projectID;
      const page = codexPage(await call("thread/list", params));
      return { ...page, data: page.data.map(value => ({ ...codexSession(value), archived: Boolean(o.archived) })) };
    }
    case "session": return codexSession(await call("thread/read", { threadId: id() }), o.sessionID);
    case "resume": return codexSession(await call("thread/resume", { threadId: id(), excludeTurns: true }), o.sessionID);
    case "messages": {
      const page = codexPage(await call("thread/items/list", { threadId: id(), limit: 50, sortDirection: "desc", ...(o.cursor ? { cursor: o.cursor } : {}) }));
      return { ...page, data: page.data.map(codexMessage) };
    }
    case "models": {
      const providerID = o.providerID || "codex";
      return { data: (await allPages(call, "model/list", { ...(o.providerID ? { modelProvider: o.providerID } : {}) }))
        .filter(value => record(value) && value.hidden !== true && (!Array.isArray(value.inputModalities) || value.inputModalities.includes("text")))
        .map(value => ({ id: value.model || value.id, providerID: value.providerID || providerID, name: value.displayName || value.name || value.model || value.id,
          variants: (value.supportedReasoningEfforts || []).map(effort => effort.reasoningEffort), enabled: true })) };
    }
    case "create": {
      check(text(o.directory) && new TextEncoder().encode(o.directory).length <= 4096 && !/[\u0000-\u001f\u007f]/.test(o.directory) && !o.directory.startsWith("//") && !o.directory.includes("://") && (/^\//.test(o.directory) || /^[A-Za-z]:[\\/]/.test(o.directory)),
        "Enter an absolute directory on this computer for the new local Codex conversation.");
      const assigned = o.projectID && o.projectID !== CODEX_ALL_PROJECTS && o.projectID !== CODEX_UNASSIGNED;
      const result = await call("thread/start", { cwd: o.directory, ...(assigned ? { projectId: o.projectID } : {}) });
      const session = codexSession(result);
      return session;
    }
    case "rename": return call("thread/name/set", { threadId: id(), name: o.title });
    case "delete": return call("thread/delete", { threadId: id() });
    case "prompt": {
      const input = [{ type: "text", text: o.text }];
      // The persisted environment/cwd and permissions are deliberately omitted.
      return call("turn/start", { threadId: id(), input, ...(o.model?.id ? { model: o.model.id } : {}), ...(o.model?.variant ? { effort: o.model.variant } : {}) });
    }
    case "abort": {
      const response = codexPage(await call("thread/turns/list", { threadId: id(), limit: 100, sortDirection: "desc", itemsView: "notLoaded" }));
      const active = response.data.find(turn => turn.status === "inProgress");
      if (!active) return {};
      check(text(active.id) && active.id, "Codex did not identify the active turn.");
      return call("turn/interrupt", { threadId: id(), turnId: active.id });
    }
    default: throw new Error("This action is not available for Codex.");
  }
}
