import { deviceServices, executeCodex, codexActivity, codexEnvironmentLabel, collectionPage, isMainSession, messageInfo, milliseconds, modelCatalog, modelKey, modelReference, operation, projectDirectory, projectName, sessionActivitySnapshot, sessionInfo, sessionModel, unwrap } from "./opencode.mjs";
import { DeviceRequestQueue } from "./request-queue.mjs";
import { renderSessionActivity, updateSessionActivity } from "./session-activity.mjs";
import { renderConversation } from "./chat-view.mjs";
import { collectConversationExport, downloadConversationExport } from "./export.mjs";
import { createStatisticsView } from "./statistics-view.mjs";
import { createQuestionsView } from "./questions-view.mjs";
import { createAutomationsView } from "./automations-view.mjs";
import { createMonitoringView, renderMonitoringSummary } from "./monitoring-view.mjs";
import { initializeWorkspaceLayout } from "./workspace-layout.mjs";
import { t, getLocale, getLanguage, bindText, message } from "./i18n.mjs";

const $ = (id) => document.getElementById(id);
const requestQueue = new DeviceRequestQueue();
const BASE_TITLE = "MiniCodeBridge";
// Each tab names the conversation it shows, so several open chats stay
// distinguishable in the browser's tab strip.
function setDocumentTitle(title) {
  const clean = typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  if (!clean) {
    document.title = BASE_TITLE;
    return;
  }
  document.title = (clean.length > 80 ? clean.slice(0, 79) + "…" : clean) + " · " + BASE_TITLE;
}
const workspaceReadFailures = new WeakMap();
let workspaceReadNotice = null;
let workspaceNoticeRevision = 0;
const ACTIVITY_POLL_MS = 4000;
const ACTIVITY_TTL_MS = 20000;
const ACTIVITY_DIRECTORY_BUDGET = 4;
let statisticsView;
let automationsView;
let questionsView;
let monitoringView;
let workspaceLayout;
let pairingFocusTarget;
const state = {
  me: null, csrf: "", view: "workspace", devices: [], device: null, projects: [], project: null,
  revokedDeviceIDs: new Set(), service: "opencode", serviceChoices: new Map(), archived: false, codexCreateTarget: null,
  sessions: [], questionSessions: [], session: null, version: 0, sessionCursor: null, messageCursor: null,
  sessionPages: 1, messagePages: 1, sessionRevision: 0, projectsBusy: null,
  messages: new Map(), drafts: new Map(), scope: 0, readAbort: new AbortController(),
  deviceBusy: false, sessionsBusy: null, messagesBusy: null, promptBusy: false,
  creating: false, olderLoaded: false, source: null, eventTimer: null, lastRender: "",
  pairingExpiry: 0, pairingTimer: null, pairingBusy: false, retryCandidate: null,
  passwordBusy: false, exportBusy: null, lastExportCount: null,
  recent: { limit: 5, items: [] }, preferencesBusy: false,
  media: new Map(), mediaRevision: 0,
  models: [], modelsFor: "", modelsBusy: null, modelsRevision: 0, modelError: "", modelBusy: null,
  modelChoices: new Map(), detailBusy: null, sessionAction: null, renameTarget: null,
  uncertainModels: new Set(),
  activity: null,
};

class APIError extends Error {
  constructor(value, status = 0) {
    super(typeof value === "object" ? t(value.key, value.params) : value);
    this.status = status;
    this.translation = typeof value === "object" ? value : null;
  }
}

function node(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== "") element.textContent = text;
  return element;
}

function uiNode(tag, className, key, params = {}) {
  const element = node(tag, className);
  bindText(element, key, params);
  return element;
}

function displayProjectName(project) {
  const name = projectName(project);
  return project?._codexScope ? t(name) : name;
}

function uiOption(key, value, params = {}) {
  const option = new Option("", value);
  bindText(option, key, params);
  return option;
}

function rawText(element, text) {
  delete element.dataset.i18n;
  delete element.dataset.i18nParams;
  element.textContent = text;
}

function dateNode(value, detailed = false) {
  const element = node(detailed ? "dd" : "span", "", dateLabel(value, detailed));
  element.dataset.dateValue = JSON.stringify(value ?? null);
  element.dataset.dateDetailed = String(detailed);
  return element;
}

function dateLabel(value, detailed = false) {
  const ms = milliseconds(value);
  if (!ms) return t("Not yet connected");
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return t("Unknown time");
  return detailed ? date.toLocaleString(getLocale()) : date.toLocaleDateString(getLocale(), { month: "short", day: "numeric" });
}

function notice(id, message = "", tone = "") {
  if (id === "workspace-notice") { workspaceReadNotice = null; workspaceNoticeRevision += 1; }
  const target = $(id);
  bindText(target, message);
  target.hidden = !message;
  target.classList.toggle("notice-error", tone === "error");
  target.classList.toggle("notice-warning", tone === "warning");
}

function announce(message, tone = "error") {
  const target = $("global-notice");
  bindText(target, message);
  target.hidden = !message;
  target.setAttribute("role", tone === "error" ? "alert" : "status");
}

async function api(path, { method = "GET", data, signal, timeout = 40000 } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  try {
    const headers = { Accept: "application/json" };
    if (method !== "GET") headers["X-CSRF-Token"] = state.csrf;
    if (data !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(path, {
      method, headers, body: data === undefined ? undefined : JSON.stringify(data),
      signal: controller.signal, credentials: "same-origin", cache: "no-store",
    });
    if (response.status === 401 || (response.redirected && new URL(response.url).pathname === "/login")) {
      // Session rotation can invalidate an in-flight poll before the password
      // response arrives. The password form owns navigation while it is busy.
      if (!state.passwordBusy) window.location.assign("/login");
      throw new APIError("Your sign-in session has expired.", 401);
    }
    let payload;
    const text = await response.text();
    try { payload = text ? JSON.parse(text) : {}; } catch {
      throw new APIError("The server returned an unexpected response.", response.status);
    }
    if (!response.ok) throw new APIError(typeof payload.error === "string" ? payload.error : message("Request failed ({status}).", { status: response.status }), response.status);
    return payload;
  } catch (error) {
    if (timedOut) throw new APIError("The connection timed out. Delivery could not be confirmed.", 504);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function relay(command, { deviceID = state.device?.id, signal = state.readAbort.signal } = {}) {
  if (!deviceID) throw new Error("Choose a connected computer first.");
  return requestQueue.enqueue(deviceID, async () => {
    // Keep an already dispatched read in the queue even when its view changes.
    // The native connector is synchronous; its RPC must finish before the next.
    if (command.service === "codex") {
      return executeCodex(command, async (method, params) => {
        if (signal?.aborted) throw new DOMException("The selected workspace changed.", "AbortError");
        const envelope = await api("/api/devices/" + encodeURIComponent(deviceID) + "/codex", { method: "POST", data: { method, params } });
        let payload;
        try { payload = typeof envelope.body === "string" && envelope.body ? JSON.parse(envelope.body) : envelope.body; }
        catch { throw new APIError("Codex returned an unsupported response.", 502); }
        if (envelope.status < 200 || envelope.status >= 300) {
          const code = typeof payload?.error === "string" ? payload.error : payload?.error?.code || payload?.code;
          if (code === "codex_thread_requires_local_resume") throw new APIError("Open this conversation in Codex on the paired computer with its original environment, then select it here again. Its saved history is still available.", envelope.status);
          const known = {
            codex_disabled: "Enable Codex in the local connector to use both services.",
            codex_unavailable: "Codex is not connected. Start its local app server and check the connector configuration.",
            codex_connection_lost: "The connection to Codex was lost. Reconnect Codex on this computer and select the conversation again.",
            codex_thread_context_changed: "The Codex execution environment changed. Check it in Codex on this computer, then select the conversation again.",
            codex_local_environment_unavailable: "The local Codex environment is unavailable. Create the local conversation in Codex on this computer, then refresh the list.",
            codex_delivery_unknown: "Delivery to Codex could not be confirmed. Refresh the conversation before explicitly trying again.",
            codex_response_delivery_unknown: "Delivery to Codex could not be confirmed. Refresh the conversation before explicitly trying again.",
            codex_request_resolved_or_stale: "This Codex request is no longer pending. Refresh to see the current questions.",
            codex_operation_not_allowed: "This Codex operation is unavailable. Update the connector and check the local Codex version.",
          };
          const detail = known[code] || (typeof payload?.error === "string" ? payload.error : payload?.error?.message || "Codex request failed.");
          throw new APIError(message("{error} (Codex {status}).", { error: message(detail), status: envelope.status }), envelope.status);
        }
        return payload;
      });
    }
    const envelope = await api("/api/devices/" + encodeURIComponent(deviceID) + "/request", {
      method: "POST", data: command,
    });
    const raw = envelope.body;
    let payload = raw;
    if (typeof raw === "string" && raw.length) {
      try { payload = JSON.parse(raw); } catch { payload = raw; }
    }
    if (envelope.status < 200 || envelope.status >= 300) {
      let detail = typeof payload === "object" ? payload?.error?.message || payload?.error || payload?.message || payload?.data?.message : payload;
      if (typeof detail !== "string") detail = "OpenCode request failed";
      throw new APIError(message("{error} (OpenCode {status}).", { error: message(detail.slice(0, 1000)), status: envelope.status }), envelope.status);
    }
    return payload;
  }, signal);
}

function workspaceReadContext() {
  return JSON.stringify([state.scope, state.device?.id, state.service, state.version,
    state.project?.id, state.project ? projectDirectory(state.project) : "", state.session?.id,
    state.session?.directory || (state.project ? projectDirectory(state.project) : "")]);
}

function workspaceRead(resource, page = null) {
  const context = workspaceReadContext();
  return { context, key: JSON.stringify([context, resource, page]), noticeRevision: workspaceNoticeRevision };
}

function failedWorkspaceRead(error, read) {
  if ([429, 502, 503, 504].includes(error?.status)) workspaceReadFailures.set(error, read);
  return error;
}

function completedWorkspaceRead(read) {
  // Only a successful refresh of the failed resource owns its error banner.
  // Other reads must not dismiss a mutation warning or a newer user notice.
  if (read.context === workspaceReadContext() && workspaceReadNotice?.key === read.key) notice("workspace-notice");
}

function handleError(error, location = "global-notice") {
  if (error?.name === "AbortError" || error?.status === 401) return;
  const read = workspaceReadFailures.get(error);
  if (read && read.context !== workspaceReadContext()) return;
  // Preserve action warnings/errors and feedback newer than this read. An old
  // success notice must not hide a genuine failure of a later refresh.
  if (read && location === "workspace-notice" && !workspaceReadNotice) {
    const banner = $("workspace-notice");
    if (!banner.hidden && (read.noticeRevision !== workspaceNoticeRevision
      || banner.classList.contains("notice-warning") || banner.classList.contains("notice-error"))) return;
  }
  if (location === "global-notice") announce(error.translation || error.message || "Something went wrong.");
  else {
    notice(location, error.translation || error.message || "Something went wrong.", "error");
    if (location === "workspace-notice" && read) workspaceReadNotice = read;
  }
}

function draftKey(deviceID = state.device?.id, sessionID = state.session?.id) {
  return deviceID && sessionID ? deviceID + (state.service === "codex" ? ":codex" : "") + ":" + sessionID : null;
}

// The selected computer, service, project and conversation are a browser
// preference for the signed-in account, not source data.  Persist only their
// original identifiers: no titles, prompts or message content.
const SELECTION_STORAGE = "mcb.workspace.selection";

function selectionStorageKey() {
  return state.me?.username ? SELECTION_STORAGE + "." + state.me.username : "";
}

function savedSelection() {
  const key = selectionStorageKey();
  if (!key) return null;
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(key) || "null");
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const identifier = (item) => typeof item === "string" && item.length > 0 && item.length <= 128 ? item : "";
    return {
      deviceID: identifier(value.deviceID),
      service: value.service === "codex" ? "codex" : "opencode",
      projectID: identifier(value.projectID),
      sessionID: identifier(value.sessionID),
      archived: value.archived === true,
    };
  } catch {
    return null;
  }
}

function rememberSelection() {
  const key = selectionStorageKey();
  if (!key) return;
  try {
    if (!state.device) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    globalThis.localStorage?.setItem(key, JSON.stringify({
      deviceID: state.device.id, service: state.service,
      projectID: state.project?.id || "", sessionID: state.session?.id || "", archived: state.archived,
    }));
  } catch {
    /* Optional browser storage: the current page keeps its selection anyway. */
  }
}

function sessionActivityScope() {
  return state.device?.online && !state.device.revoked && state.project && state.version
    ? JSON.stringify([state.device.id, state.version, state.project.id, projectDirectory(state.project)]) : "";
}

function ensureSessionActivity(reset = false) {
  const key = sessionActivityScope();
  if (reset || !state.activity || state.activity.key !== key) {
    state.activity?.abort.abort();
    state.activity = { key, abort: new AbortController(), snapshots: new Map(), revisions: new Map(),
      attempts: new Map(), priority: new Set(), pending: null, again: false, cursor: 0, nextRefresh: 0 };
  }
  return state.activity;
}

function sessionActivityDirectory(session) {
  if (state.version === 2) return "";
  const directory = session.directory || projectDirectory(state.project);
  return typeof directory === "string" && directory ? directory : null;
}

function sessionActivityGroups() {
  const groups = new Map();
  for (const session of state.sessions.filter(isMainSession)) {
    const key = sessionActivityDirectory(session);
    if (key === null) continue;
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(session.id);
  }
  return groups;
}

function sessionActivity(session, now = Date.now()) {
  if (state.version === 3) return session._codexSampledAt && now - session._codexSampledAt < ACTIVITY_TTL_MS ? codexActivity(session) : { type: "unknown" };
  if (state.session?.id === session.id && questionsView?.waiting()) return { type: "waiting" };
  const activity = ensureSessionActivity();
  const snapshot = activity.snapshots.get(sessionActivityDirectory(session));
  if (!activity.key || !snapshot || !snapshot.members.has(session.id)
      || now < snapshot.sampledAt || now - snapshot.sampledAt >= ACTIVITY_TTL_MS) {
    return { type: "unknown" };
  }
  // A new row absent from an older response has not yet been observed idle.
  return snapshot.statuses.get(session.id) || { type: "idle" };
}

function updateSessionActivities() {
  const sessions = new Map(state.sessions.map(session => [session.id, session]));
  const now = Date.now();
  for (const item of $("session-list").querySelectorAll(".session-item[data-session-id]")) {
    const session = sessions.get(item.dataset.sessionId);
    updateSessionActivity(item.querySelector(".session-activity"), session ? sessionActivity(session, now) : { type: "unknown" });
  }
}

function resetSessionActivity() {
  ensureSessionActivity(true);
  updateSessionActivities();
}

function invalidateSessionActivity(target) {
  const activity = ensureSessionActivity();
  if (!target || target.context !== activity.key) return;
  activity.snapshots.delete(target.directory);
  activity.revisions.set(target.directory, (activity.revisions.get(target.directory) || 0) + 1);
  activity.attempts.delete(target.directory);
  activity.priority.add(target.directory);
  updateSessionActivities();
}

async function refreshSessionActivity(force = false) {
  if (state.version === 3) { updateSessionActivities(); return; }
  const activity = ensureSessionActivity();
  updateSessionActivities();
  if (!activity.key || document.hidden || state.passwordBusy || state.view !== "workspace") return;
  if (activity.pending) {
    if (force) activity.again = true;
    return activity.pending.promise;
  }
  const now = Date.now();
  if (!force && now < activity.nextRefresh) return;
  const groups = sessionActivityGroups();
  for (const collection of [activity.snapshots, activity.attempts, activity.revisions]) {
    for (const key of collection.keys()) if (!groups.has(key)) collection.delete(key);
  }
  for (const key of activity.priority) if (!groups.has(key)) activity.priority.delete(key);
  const keys = [...groups.keys()];
  if (!keys.length) return;
  const ordered = [...activity.priority, ...keys.slice(activity.cursor), ...keys.slice(0, activity.cursor)];
  const selected = [];
  const seen = new Set();
  for (const key of ordered) {
    if (seen.has(key)) continue;
    seen.add(key);
    const attempt = activity.attempts.get(key);
    if (attempt?.unsupported && now < attempt.next) continue;
    if (!force && attempt && now < attempt.next) continue;
    selected.push({ key, members: new Set(groups.get(key)) });
    activity.priority.delete(key);
    activity.cursor = (keys.indexOf(key) + 1) % keys.length;
    if (selected.length >= ACTIVITY_DIRECTORY_BUDGET) break;
  }
  activity.nextRefresh = now + ACTIVITY_POLL_MS;
  if (!selected.length) return;
  const version = state.version;
  const deviceID = state.device.id;
  const current = () => state.activity === activity && sessionActivityScope() === activity.key && !activity.abort.signal.aborted;
  const pending = { promise: null };
  activity.pending = pending;
  pending.promise = (async () => {
    try {
      for (const { key, members } of selected) {
        if (!current() || document.hidden || state.passwordBusy || state.view !== "workspace") break;
        const sampledAt = Date.now();
        const revision = activity.revisions.get(key) || 0;
        const controller = new AbortController();
        const abort = () => controller.abort();
        activity.abort.signal.addEventListener("abort", abort, { once: true });
        // A queued or delayed read cannot claim to be a fresh status sample.
        const expiry = setTimeout(abort, ACTIVITY_TTL_MS);
        activity.attempts.set(key, { next: sampledAt + ACTIVITY_POLL_MS, unsupported: false });
        try {
          const response = await relay(operation(version, "activity", { directory: key }), { deviceID, signal: controller.signal });
          if (!current() || (activity.revisions.get(key) || 0) !== revision || !sessionActivityGroups().has(key)) continue;
          if (controller.signal.aborted || Date.now() - sampledAt >= ACTIVITY_TTL_MS) {
            activity.snapshots.delete(key);
            continue;
          }
          activity.snapshots.set(key, { statuses: sessionActivitySnapshot(version, response), sampledAt, members });
        } catch (error) {
          if (!current() || (activity.revisions.get(key) || 0) !== revision) continue;
          activity.snapshots.delete(key);
          const unsupported = [403, 404, 405, 501].includes(error.status);
          activity.attempts.set(key, { next: Date.now() + (unsupported ? 60000 : ACTIVITY_POLL_MS), unsupported });
          // Status is optional presentation. Authentication handling remains in
          // api(), while unavailable or invalid snapshots quietly show unknown.
        } finally {
          clearTimeout(expiry);
          activity.abort.signal.removeEventListener("abort", abort);
          if (current()) updateSessionActivities();
        }
      }
    } finally {
      if (activity.pending === pending) activity.pending = null;
      if (current() && activity.again) {
        activity.again = false;
        void refreshSessionActivity(true);
      }
    }
  })();
  return pending.promise;
}

function invalidateSessionReads(deviceID, projectID) {
  // Changing chats within this project does not make an older list safe, but a
  // completed write on another workspace must not discard this workspace's list.
  if (state.device?.id === deviceID && state.project?.id === projectID) state.sessionRevision += 1;
}

function saveDraft() {
  const key = draftKey();
  if (key) state.drafts.set(key, $("prompt-input").value);
}

function nextScope() {
  saveDraft();
  cancelExport(false);
  state.scope += 1;
  state.readAbort.abort();
  state.readAbort = new AbortController();
  state.messagesBusy = null;
  state.sessionsBusy = null;
  state.projectsBusy = null;
  state.detailBusy = null;
  clearTimeout(state.eventTimer);
  return state.scope;
}

function resetConversation() {
  state.session = null;
  setDocumentTitle("");
  state.media.clear();
  state.mediaRevision += 1;
  questionsView?.setContext(null);
  state.messages.clear();
  state.messageCursor = null;
  state.messagePages = 1;
  state.olderLoaded = false;
  state.lastRender = "";
  $("message-list").replaceChildren();
  $("older-messages").hidden = true;
  $("composer-form").hidden = true;
  $("prompt-input").value = "";
  $("refresh-chat-button").disabled = true;
  $("rename-session-button").hidden = true;
  $("delete-session-button").hidden = true;
  notice("workspace-notice");
  updateComposer();
}

function empty(title, description = "", canPair = false) {
  $("workspace-empty").hidden = false;
  bindText($("empty-title"), title);
  bindText($("empty-description"), description);
  $("empty-description").hidden = !description;
  $("empty-add-button").hidden = !canPair;
  $("message-list").hidden = true;
  setDocumentTitle("");
  if (state.project) rawText($("conversation-title"), displayProjectName(state.project));
  else bindText($("conversation-title"), "Workspace");
  if (state.device) rawText($("conversation-context"), state.device.name);
  else rawText($("conversation-context"), "");
  $("conversation-context").hidden = !state.device;
  renderRecentConversations();
}

function recentItem(item) {
  return item && typeof item === "object"
    && ["device_id", "service", "project_id", "session_id", "title"].every(field => typeof item[field] === "string")
    && (item.service === "opencode" || item.service === "codex");
}

function renderRecentConversations() {
  const section = $("recent-conversations");
  const list = $("recent-list");
  const devices = availableDevices();
  const items = state.recent.items
    .filter(recentItem)
    .filter(item => devices.some(device => device.id === item.device_id));
  // A start page without computers keeps the pairing hint; with computers it
  // lists the account's newest conversations instead of another pairing hint.
  const visible = !state.session && devices.length > 0 && items.length > 0
    && !$("workspace-empty").hidden;
  section.hidden = !visible;
  list.replaceChildren();
  if (!visible) return;
  for (const item of items) {
    const device = devices.find(entry => entry.id === item.device_id);
    const row = node("li", "recent-item");
    const button = node("button", "recent-button");
    button.type = "button";
    button.dataset.deviceId = item.device_id;
    button.dataset.sessionId = item.session_id;
    const title = node("span", "recent-title", item.title);
    const meta = node("span", "recent-meta");
    meta.append(node("span", "", device.name), dateNode(item.visited_at));
    if (!device.online) meta.append(uiNode("span", "recent-offline", "Offline"));
    button.append(title, meta);
    button.addEventListener("click", () => openRecentConversation(item));
    row.append(button);
    list.append(row);
  }
}

async function loadRecentConversations() {
  try {
    const payload = await api("/api/me/recent");
    state.recent = {
      limit: Number.isInteger(payload?.limit) && payload.limit >= 1 ? payload.limit : 5,
      items: Array.isArray(payload?.items) ? payload.items.filter(recentItem) : [],
    };
    $("recent-limit").value = String(state.recent.limit);
    renderRecentConversations();
  } catch {
    // The start page is a convenience list. A failed read must not block the
    // workspace, devices or conversations that are already available.
  }
}

async function recordRecentVisit(session) {
  if (!state.device || !state.project || !session?.id) return;
  const entry = {
    device_id: state.device.id, service: state.service,
    project_id: state.project.id, session_id: session.id,
    title: String(session.title || "").slice(0, 300),
  };
  try {
    await api("/api/me/recent", { method: "POST", data: entry });
  } catch {
    // Recording a visit is best effort; the selected conversation stays open.
    return;
  }
  state.recent.items = [{ ...entry, visited_at: Math.floor(Date.now() / 1000) }, ...state.recent.items
    .filter(item => !(item.device_id === entry.device_id && item.session_id === entry.session_id))]
    .slice(0, state.recent.limit);
  renderRecentConversations();
}

async function openRecentConversation(item) {
  const device = availableDevices().find(entry => entry.id === item.device_id);
  if (!device) {
    notice("workspace-notice", "This computer is no longer available.");
    return;
  }
  showView("workspace");
  try {
    if (state.device?.id !== device.id || state.service !== item.service) await selectDevice(device.id, item.service);
    if (state.device?.id !== device.id) return;
    if (!state.device.online) {
      notice("workspace-notice", "This computer is offline. Start its MiniCodeBridge connector to open the conversation.");
      return;
    }
    if (state.project?.id !== item.project_id) {
      if (!state.projects.some(project => project.id === item.project_id)) {
        notice("workspace-notice", "This project is no longer available on the computer.");
        return;
      }
      await selectProject(item.project_id);
    }
    if (state.device?.id !== device.id || state.project?.id !== item.project_id) return;
    const session = state.sessions.find(entry => entry.id === item.session_id && isMainSession(entry));
    if (!session) {
      notice("workspace-notice", "This conversation is not in the loaded list. Load more conversations in the sidebar.");
      return;
    }
    await selectSession(session);
  } catch (error) {
    handleError(error, "workspace-notice");
  }
}

async function saveHomePreferences(event) {
  event.preventDefault();
  if (state.preferencesBusy) return;
  const limit = Number($("recent-limit").value);
  state.preferencesBusy = true;
  $("preferences-submit").disabled = true;
  try {
    const payload = await api("/api/me/preferences", { method: "POST", data: { recent_limit: limit } });
    state.recent.limit = payload.recent_limit;
    state.recent.items = state.recent.items.slice(0, payload.recent_limit);
    renderRecentConversations();
    notice("preferences-notice", "Saved.");
  } catch (error) {
    notice("preferences-notice", error.message || "The setting could not be saved.", "error");
  } finally {
    state.preferencesBusy = false;
    $("preferences-submit").disabled = false;
  }
}

function updateManagementActivity() {
  const enabled = Boolean(state.me) && !state.passwordBusy;
  statisticsView?.setActive(enabled && state.me.is_admin && state.view === "statistics");
  automationsView?.setActive(enabled && state.view === "automations");
  questionsView?.setActive(enabled && state.view === "workspace");
  monitoringView?.setActive(enabled && state.view === "statistics" ? "statistics" : null);
}

function showView(view) {
  if (view === "admin" && !state.me?.is_admin) return;
  if (!["workspace", "devices", "automations", "admin", "statistics"].includes(view)) return;
  state.view = view;
  for (const name of ["workspace", "devices", "automations", "admin", "statistics"]) {
    const section = $("view-" + name);
    if (section) section.hidden = name !== view;
  }
  updateManagementActivity();
  for (const button of document.querySelectorAll("[data-view]")) {
    const active = button.dataset.view === view;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  workspaceLayout?.onViewChange(view);
  if (view === "devices") refreshDevices().catch(handleError);
  if (view === "admin") loadUsers().catch(handleError);
  if (view === "workspace") {
    void refreshSessionActivity(true);
    void questionsView?.load();
    if (state.session) loadMessages().catch((e) => handleError(e, "workspace-notice"));
  }
}

function updateDeviceStatus() {
  const current = state.device;
  const status = $("device-status");
  status.replaceChildren();
  const label = !current ? "No computer selected" : current.revoked ? "Access revoked" : current.online ? "Connected" : "Offline";
  status.append(node("span", "status-dot" + (current?.online && !current.revoked ? " online" : current?.revoked ? " revoked" : "")), uiNode("span", "", label));
  if (!current) bindText($("sync-status"), "Choose a computer");
  else if (!current.online || current.revoked) bindText($("sync-status"), label);
}

function availableDevices(values = state.devices) {
  return values.filter(device => device && typeof device.id === "string" && !device.revoked && !state.revokedDeviceIDs.has(device.id));
}

function renderServicePicker() {
  const select = $("service-select");
  const services = deviceServices(state.device);
  select.disabled = !state.device;
  for (const option of select.options) option.disabled = !services.includes(option.value);
  select.value = state.service;
  const status = $("service-status");
  bindText(status, "ChatGPT cloud chats are not included.");
  status.hidden = !state.device || state.service !== "codex";
  $("archived-sessions-label").hidden = state.service !== "codex";
  $("archived-sessions").checked = state.archived;
  bindText(document.querySelector('label[for="prompt-input"]'), state.service === "codex" ? "Message Codex" : "Message OpenCode");
}

function renderDevices() {
  const devices = availableDevices();
  automationsView?.setDevices(devices, state.device?.id);
  monitoringView?.setDevices(devices, state.device?.id);
  $("device-count").textContent = devices.length.toLocaleString(getLocale());
  const select = $("device-select");
  select.replaceChildren(uiOption("Select a computer", ""));
  for (const device of devices) {
    select.add(device.online ? new Option(device.name, device.id) : uiOption("{name} · Offline", device.id, { name: device.name }));
  }
  select.value = devices.some(device => device.id === state.device?.id) ? state.device.id : "";
  updateDeviceStatus();
  renderServicePicker();
  syncQuestionsContext();
  const grid = $("devices-grid");
  const disclosures = new Map([...grid.querySelectorAll(".device-card")].map(card => [card.dataset.deviceId, {
    open: Boolean(card.querySelector(".monitor-agent-details")?.open),
    scroll: card.querySelector(".monitor-agent-projects")?.scrollTop || 0,
  }]));
  const focused = document.activeElement;
  const focusedDevice = focused?.closest(".device-card")?.dataset.deviceId;
  const focusedPart = focused?.matches(".monitor-agent-details > summary") ? ".monitor-agent-details > summary"
    : focused?.matches(".monitor-agent-projects") ? ".monitor-agent-projects" : null;
  grid.replaceChildren();
  if (!devices.length) {
    const card = node("div", "device-empty");
    card.append(uiNode("h2", "", "No computers connected."));
    grid.append(card);
    return;
  }
  for (const device of devices) {
    const card = node("article", "device-card");
    card.dataset.deviceId = device.id;
    const heading = node("div", "device-card-header");
    const name = node("div");
    name.append(node("h2", "", device.name), device.platform ? node("p", "device-platform", device.platform) : uiNode("p", "device-platform", "Platform not reported"));
    const label = device.online ? "Online" : "Offline";
    const badge = uiNode("span", "status-pill " + (device.online ? "online" : ""), label);
    heading.append(name, badge);
    const details = node("dl", "device-details");
    details.append(uiNode("dt", "", "Last connected"), dateNode(device.last_seen, true));
    const actions = node("div", "device-card-actions");
    const open = uiNode("button", "button secondary", "Open workspace");
    open.type = "button";
    open.disabled = !device.online;
    open.addEventListener("click", () => { showView("workspace"); selectDevice(device.id).catch((e) => handleError(e, "workspace-notice")); });
    actions.append(open);
    const revoke = uiNode("button", "button ghost", "Remove");
    revoke.type = "button";
    revoke.addEventListener("click", async () => {
      const approved = await confirmAction("Remove computer?", message("{name} will be removed from this account and its connector disconnected. A new pairing code will be required to connect it again.", { name: device.name }), "Remove");
      if (!approved) return;
      revoke.disabled = true;
      try {
        await api("/api/devices/" + encodeURIComponent(device.id) + "/revoke", { method: "POST", data: {} });
        // A list request started before revocation may still be in flight.
        // Do not let its old row restore a card or any computer selector.
        state.revokedDeviceIDs.add(device.id);
        state.devices = availableDevices();
        if (state.device?.id === device.id) await selectDevice("");
        else renderDevices();
        await refreshDevices();
      } catch (error) { revoke.disabled = false; handleError(error); }
    });
    actions.append(revoke);
    card.append(heading, details, renderMonitoringSummary(device, { document }), actions);
    grid.append(card);
    const saved = disclosures.get(device.id), disclosure = card.querySelector(".monitor-agent-details");
    if (saved && disclosure) {
      disclosure.open = saved.open;
      const projects = disclosure.querySelector(".monitor-agent-projects");
      if (projects) projects.scrollTop = saved.scroll;
    }
  }
  if (focusedDevice && focusedPart) [...grid.children].find(card => card.dataset.deviceId === focusedDevice)?.querySelector(focusedPart)?.focus({ preventScroll: true });
}

async function refreshDevices() {
  if (state.deviceBusy || !state.me || state.passwordBusy) return;
  state.deviceBusy = true;
  try {
    const payload = await api("/api/devices");
    if (state.passwordBusy) return;
    const old = state.device;
    const devices = Array.isArray(payload.devices) ? payload.devices : [];
    for (const device of devices) if (device?.revoked && typeof device.id === "string") state.revokedDeviceIDs.add(device.id);
    state.devices = availableDevices(devices);
    const selected = old ? state.devices.find(device => device.id === old.id) : null;
    if (old && !selected) {
      // Clear a removed device through the ordinary selection boundary, which
      // saves its draft before clearing identity and cancels outstanding reads.
      await selectDevice("");
      return;
    }
    if (old) state.device = selected;
    renderDevices();
    if (old && (!state.device || state.device.revoked || !state.device.online) && old.online) {
      resetSessionActivity();
      nextScope();
      resetConversation();
      empty("This computer is offline.", "Reconnect the local connector to browse and continue its conversations.");
      $("project-select").disabled = true;
      $("new-chat-button").disabled = true;
      $("session-list").replaceChildren(uiNode("p", "sidebar-hint", "The computer must be online to load its conversations."));
    } else if (old && state.device?.online && !state.device.revoked && !old.online) {
      await selectDevice(state.device.id);
      await applySavedConversation(savedSelection());
    } else if (old && state.device?.online && JSON.stringify(deviceServices(old)) !== JSON.stringify(deviceServices(state.device))) {
      await selectDevice(state.device.id);
      await applySavedConversation(savedSelection());
    } else if (old && state.device?.online && old.version !== state.device.version) {
      resetSessionActivity();
      void refreshSessionActivity(true);
      state.modelsFor = "";
      if (state.session) loadModels(true).catch((error) => handleError(error, "workspace-notice"));
    } else if (!old && state.devices.length === 1 && state.devices[0].online && !state.devices[0].revoked) {
      await selectDevice(state.devices[0].id);
    }
    updateComposer();
  } finally { state.deviceBusy = false; }
}

function startEvents(deviceID) {
  state.source?.close();
  state.source = null;
  resetSessionActivity();
  if (state.passwordBusy) return;
  const source = new EventSource("/api/devices/" + encodeURIComponent(deviceID) + "/events");
  state.source = source;
  source.addEventListener("opencode", (event) => {
    if (state.source !== source || state.device?.id !== deviceID || state.service !== "opencode" || document.hidden || state.passwordBusy) return;
    clearTimeout(state.eventTimer);
    state.eventTimer = setTimeout(() => {
      if (state.source !== source || state.device?.id !== deviceID || state.service !== "opencode" || state.passwordBusy) return;
      loadMessages().catch((e) => handleError(e, "workspace-notice"));
      void questionsView?.load();
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      const type = payload?.type || payload?.payload?.type || "";
      if (/^session\./.test(type)) void refreshSessionActivity(true);
      if (/^session\.(created|updated|renamed|deleted|archived|unarchived|moved|forked)$/.test(type)) {
        loadSessions().catch((e) => handleError(e, "workspace-notice"));
      }
      if (type === "project.updated") refreshProjects().catch((e) => handleError(e, "workspace-notice"));
    }, 400);
  });
  source.addEventListener("resync", () => {
    if (state.source !== source || state.device?.id !== deviceID) return;
    resetSessionActivity();
    if (document.hidden || state.passwordBusy) return;
    void refreshSessionActivity(true);
    if (state.session) refreshConversation().catch((e) => handleError(e, "workspace-notice"));
    else if (state.project) loadSessions().catch((e) => handleError(e, "workspace-notice"));
  });
  source.addEventListener("status", () => {
    if (state.source !== source || state.device?.id !== deviceID) return;
    resetSessionActivity();
    refreshDevices().then(() => {
      if (state.source === source && state.device?.id === deviceID) return refreshSessionActivity(true);
    }).catch(handleError);
  });
  source.onerror = () => {
    if (state.source === source && state.device?.id === deviceID) {
      resetSessionActivity();
      if (state.device.online) bindText($("sync-status"), "Reconnecting updates…");
    }
  };
}

async function selectDevice(id, chosenService = null) {
  const scope = nextScope();
  if ($("codex-create-dialog").open) $("codex-create-dialog").close();
  state.source?.close();
  state.source = null;
  state.device = availableDevices().find(device => device.id === id) || null;
  const services = deviceServices(state.device);
  const desired = chosenService || state.serviceChoices.get(id);
  state.service = desired || services[0] || "opencode";
  if (state.device) state.serviceChoices.set(id, state.service);
  state.archived = false;
  state.project = null;
  state.projects = [];  state.sessions = [];
  state.questionSessions = [];
  state.version = 0;
  state.models = [];
  state.modelsFor = "";
  state.modelsBusy = null;
  state.modelsRevision += 1;
  state.modelError = "";
  state.sessionCursor = null;
  state.sessionPages = 1;
  resetSessionActivity();
  resetConversation();
  rememberSelection();
  renderDevices();
  $("project-select").replaceChildren(uiOption("Select a project", ""));
  $("project-select").disabled = true;
  $("project-path").textContent = "";
  $("session-search").disabled = true;
  $("session-search").value = "";
  $("new-chat-button").disabled = true;
  renderSessions();
  if (!state.device) {
    const hasDevices = availableDevices().length > 0;
    empty(hasDevices ? "Select a computer" : "No computers connected.", "", !hasDevices);
    return;
  }
  startEvents(state.device.id);
  if (!state.device.online) {
    empty("This computer is offline.", "Start the MiniCodeBridge connector on this computer to access its OpenCode conversations.");
    return;
  }
  if (!services.includes(state.service)) {
    empty("Service unavailable.", "Enable this service in the local MiniCodeBridge connector.");
    return;
  }
  empty(state.service === "codex" ? "Connecting to Codex…" : "Connecting to OpenCode…");
  bindText($("sync-status"), state.service === "codex" ? "Connecting to Codex…" : "Connecting to OpenCode…");
  if (state.service === "codex") {
    const status = await relay({ service: "codex", method: "bridge/status", params: {} });
    if (scope !== state.scope) return;
    if (!status?.connected) throw new APIError("Codex is not connected. Start its local app server and check the connector configuration.", 503);
    state.version = 3;
  } else try {
    const info = await relay({ method: "GET", path: "/api/info", body: null });
    if (scope !== state.scope) return;
    // Older servers can serve their HTML web app for an unknown API path.
    // A successful HTTP status alone must not select the wrong adapter.
    if (!info || typeof info !== "object" || Array.isArray(info)) {
      throw new APIError("The current API endpoint is not available.", 404);
    }
    state.version = 2;
  } catch (error) {
    if (scope !== state.scope || error.name === "AbortError") return;
    if (error.status !== 404 && error.status !== 405) throw error;
    await relay({ method: "GET", path: "/global/health", body: null });
    if (scope !== state.scope) return;
    state.version = 1;
  }
  const response = await relay(operation(state.version, "projects"));
  if (scope !== state.scope) return;
  state.projects = collectionPage(response).items.filter((project) => project && typeof project.id === "string");
  const select = $("project-select");
  select.replaceChildren(uiOption("Select a project", ""));
  for (const project of state.projects) select.add(project._codexScope ? uiOption(projectName(project), project.id) : new Option(displayProjectName(project), project.id));
  select.disabled = !state.projects.length;
  bindText($("sync-status"), state.version === 3 ? "Codex · Connected" : "OpenCode {version} · Connected", { version: state.version });
  if (state.projects.length === 1 || state.version === 3) {
    select.value = state.projects[0].id;
    await selectProject(state.projects[0].id);
  } else {
    empty(state.projects.length ? "Select a project" : "No projects found.", state.projects.length ? "" : "Open a project in OpenCode, then refresh.");
  }
  rememberSelection();
}

async function refreshProjects() {
  if (!state.version || !state.device?.online || state.view !== "workspace") return;
  const scope = state.scope;
  if (state.projectsBusy === scope) return;
  state.projectsBusy = scope;
  const read = workspaceRead("projects");
  try {
    const response = await relay(operation(state.version, "projects"));
    if (scope !== state.scope) return;
    state.projects = collectionPage(response).items.filter((project) => project && typeof project.id === "string");
    const select = $("project-select");
    select.replaceChildren(uiOption("Select a project", ""));
    for (const project of state.projects) select.add(project._codexScope ? uiOption(projectName(project), project.id) : new Option(displayProjectName(project), project.id));
    select.disabled = !state.projects.length;
    if (state.project) {
      const current = state.projects.find((project) => project.id === state.project.id);
      if (!current) { await selectProject(""); return; }
      state.project = current;
      select.value = current.id;
      $("project-path").textContent = projectDirectory(current);
      $("project-path").title = projectDirectory(current);
    }
    completedWorkspaceRead(read);
  } catch (error) {
    if (scope !== state.scope) return;
    throw failedWorkspaceRead(error, read);
  } finally { if (state.projectsBusy === scope) state.projectsBusy = null; }
}

async function selectProject(id) {
  const scope = nextScope();
  state.project = state.projects.find((project) => project.id === id) || null;
  state.models = [];
  state.modelsFor = "";
  state.modelsBusy = null;
  state.modelsRevision += 1;
  state.modelError = "";
  state.sessions = [];
  state.questionSessions = [];
  state.sessionCursor = null;
  state.sessionPages = 1;
  resetSessionActivity();
  resetConversation();
  $("project-select").value = state.project?.id || "";
  $("project-path").textContent = state.project ? projectDirectory(state.project) : "";
  $("project-path").title = $("project-path").textContent;
  $("session-search").disabled = !state.project;
  $("session-search").value = "";
  $("new-chat-button").disabled = !state.project || !state.device?.online;
  renderSessions();
  rememberSelection();
  if (!state.project) { empty("Select a project"); return; }
  empty("Loading conversations…");
  await loadSessions();
  if (scope !== state.scope) return;
  empty(state.sessions.length || state.sessionCursor ? "Choose a conversation." : "No conversations found.", state.sessions.length ? "" : state.sessionCursor ? "No main conversations in the loaded pages. Load more conversations to continue." : "Use + next to Conversations to create one.");
}

function renderSessions() {
  const target = $("session-list");
  target.replaceChildren();
  const filter = $("session-search").value.trim().toLocaleLowerCase(getLocale());
  const conversations = state.sessions.filter(isMainSession);
  const visible = conversations.filter((session) => session.title.toLocaleLowerCase(getLocale()).includes(filter));
  $("session-count").textContent = conversations.length.toLocaleString(getLocale()) + (state.sessionCursor ? "+" : "");
  $("more-sessions").hidden = !state.sessionCursor;
  if (!visible.length) {
    target.append(uiNode("p", "sidebar-hint", filter ? "No loaded conversations match your search." : state.project ? "No conversations loaded." : "Select a project to browse its conversations."));
    return;
  }
  for (const session of visible) {
    const item = node("button", "session-item" + (state.session?.id === session.id ? " active" : ""));
    item.dataset.sessionId = session.id;
    item.setAttribute("role", "listitem");
    if (state.session?.id === session.id) item.setAttribute("aria-current", "true");
    item.title = session.title;
    const meta = node("span", "session-meta");
    meta.append(uiNode("span", "", session.archived ? "Archived" : "Conversation"), dateNode(session.time?.updated || session.time?.created));
    const title = node("span", "session-title-row");
    title.append(renderSessionActivity(sessionActivity(session), { document }), node("span", "session-title", session.title));
    item.append(title, meta);
    item.addEventListener("click", () => selectSession(session).catch((e) => handleError(e, "workspace-notice")));
    target.append(item);
  }
}

async function loadSessions(more = false) {
  if (!state.project || !state.device?.online) return;
  const scope = state.scope;
  const revision = state.sessionRevision;
  if (state.sessionsBusy === scope) return;
  state.sessionsBusy = scope;
  const read = workspaceRead("sessions", more ? ["more", state.sessionCursor] : ["current", state.sessionPages]);
  $("more-sessions").disabled = true;
  try {
    const merged = more ? new Map(state.sessions.filter(isMainSession).map((session) => [session.id, session])) : new Map();
    const questionSessions = more ? new Map(state.questionSessions.map(session => [session.id, session])) : new Map();
    let cursor = more ? state.sessionCursor : null;
    const seen = new Set();
    if (cursor) seen.add(cursor);
    const wantedPages = more ? 1 : state.sessionPages;
    const pageLimit = Math.max(wantedPages, 11);
    let loadedPages = 0;
    let foundMainSession = false;
    let selectedRecord = state.session;
    // Busy subagents can fill whole source pages. Continue past empty visible
    // pages, with a bound and the original cursor available through Load more.
    for (let pageIndex = 0; pageIndex < wantedPages || (!foundMainSession && pageIndex < pageLimit); pageIndex += 1) {
      const response = await relay(operation(state.version, "sessions", {
        projectID: state.project.id, directory: projectDirectory(state.project), cursor, archived: state.archived,
      }));
      // Pagination may span a rename or model change in the serialized queue.
      // Never replace confirmed metadata with pages collected before that write.
      if (scope !== state.scope || revision !== state.sessionRevision) return;
      const page = collectionPage(response);
      for (const value of page.items) {
        const session = sessionInfo(value);
        questionSessions.set(session.id, session);
        if (session.id === state.session?.id) selectedRecord = session;
        if (isMainSession(session)) {
          merged.set(session.id, session);
          foundMainSession = true;
        } else merged.delete(session.id);
      }
      loadedPages += 1;
      cursor = page.next;
      if (!cursor || state.version === 1) break;
      if (seen.has(cursor)) throw new Error("OpenCode returned a repeated pagination cursor.");
      seen.add(cursor);
    }
    state.sessions = [...merged.values()];
    state.questionSessions = [...questionSessions.values()].slice(0, 1000);
    syncQuestionsContext();
    state.sessionCursor = cursor;
    state.sessionPages = more ? state.sessionPages + loadedPages : loadedPages;
    if (selectedRecord && !isMainSession(selectedRecord)) {
      clearChildSelection();
      return;
    }
    if (state.session) {
      const updated = state.sessions.find((session) => session.id === state.session.id);
      if (updated) { state.session = { ...state.session, ...updated }; rawText($("conversation-title"), updated.title); setDocumentTitle(updated.title); }
    }
    renderSessions();
    updateComposer();
    completedWorkspaceRead(read);
    void refreshSessionActivity();
  } catch (error) {
    if (scope !== state.scope || revision !== state.sessionRevision) return;
    throw failedWorkspaceRead(error, read);
  } finally {
    if (state.sessionsBusy === scope) {
      state.sessionsBusy = null;
      $("more-sessions").disabled = false;
    } else if (state.sessionsBusy === null) $("more-sessions").disabled = false;
  }
}

function clearChildSelection() {
  // Save the old draft and invalidate in-flight history before clearing it.
  // Never retarget an unsent child-session prompt to another conversation.
  nextScope();
  resetConversation();
  rememberSelection();
  renderSessions();
  empty("Choose a conversation.", "Subconversations are hidden.");
  void refreshSessionActivity();
}

async function selectSession(session) {
  if (!isMainSession(session)) return;
  const scope = nextScope();
  state.modelError = "";
  resetConversation();
  state.session = session;
  if (state.version === 3 && state.archived) {
    state.session = { ...session, _codexAttached: false, _codexDirectInput: false };
  } else if (state.version === 3) {
    try {
      const resumed = await relay(operation(3, "resume", { sessionID: session.id }));
      if (scope !== state.scope) return;
      state.session = { ...sessionInfo(resumed, session.id), _codexAttached: true };
    } catch (error) {
      if (scope !== state.scope) return;
      state.session = { ...session, _codexDirectInput: false, _codexAttached: false };
      handleError(error, "workspace-notice");
    }
  }
  syncQuestionsContext();
  $("workspace-empty").hidden = true;
  $("message-list").hidden = false;
  $("composer-form").hidden = false;
  rawText($("conversation-title"), session.title);
  setDocumentTitle(session.title);
  rawText($("conversation-context"), displayProjectName(state.project) + " / " + state.device.name + (state.service === "codex" ? " / Codex" : "") + (codexEnvironmentLabel(state.session) ? " / " + codexEnvironmentLabel(state.session) : ""));
  $("conversation-context").hidden = false;
  $("prompt-input").value = state.drafts.get(draftKey()) || "";
  $("refresh-chat-button").disabled = false;
  bindText($("sync-status"), "Loading messages…");
  workspaceLayout?.onSessionChange();
  updateComposer();
  renderSessions();
  rememberSelection();
  void recordRecentVisit(state.session);
  await loadMessages();
  if (scope !== state.scope) return;
  await loadSessionDetails();
  if (scope !== state.scope) return;
  await loadModels();
}

function syncQuestionsContext() {
  questionsView?.setContext(state.session && state.device && state.version ? {
    deviceID: state.device.id, online: state.device.online && !state.device.revoked, connectorVersion: state.device.version,
    version: state.version, sessionID: state.session.id, directory: state.session.directory || projectDirectory(state.project),
    sessions: state.questionSessions,
  } : null);
}

const MAX_ORIGINAL_IMAGES = 12;
const MAX_ORIGINAL_IMAGE_CHARS = 8 * 1024 * 1024;

function collectImages(value, result = [], depth = 0) {
  // Only an original message's own file attachments qualify. The scan is
  // bounded: at most a dozen images, a shallow tree and a size per data URI.
  if (result.length >= MAX_ORIGINAL_IMAGES || depth > 16 || !value || typeof value !== "object") return result;
  if (!Array.isArray(value) && value.type === "file" && typeof value.uri === "string"
      && /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(value.uri)
      && value.uri.length <= MAX_ORIGINAL_IMAGE_CHARS) {
    const image = {
      mime: typeof value.mime === "string" ? value.mime : "",
      name: typeof value.name === "string" ? value.name.slice(0, 300) : "",
      uri: value.uri,
    };
    if (!result.some(entry => entry.uri === image.uri)) result.push(image);
    return result;
  }
  for (const item of Array.isArray(value) ? value : Object.values(value)) collectImages(item, result, depth + 1);
  return result;
}

async function loadMessageImages(messageID) {
  // Fetch exactly one original message after an explicit click. The connector
  // keeps its allowlist and only skips payload removal for this route.
  if (!state.device?.online || !state.session) throw new Error(t("Open a conversation first."));
  if (state.version === 3) throw new Error(t("Codex responses do not include original images."));
  const scope = state.scope;
  const sessionID = state.session.id;
  const directory = state.session.directory || (state.project ? projectDirectory(state.project) : "");
  let response;
  try {
    response = await relay(operation(state.version, "message", { sessionID, messageID, directory }));
  } catch (error) {
    if (error?.status === 403) throw new Error(t("Update this computer's MiniCodeBridge connector to show images."));
    throw error;
  }
  if (scope !== state.scope || state.session?.id !== sessionID) throw new Error(t("The selected conversation changed."));
  const images = collectImages(unwrap(response));
  if (!images.length) throw new Error(t("This message contains no readable image."));
  state.media.set(messageID, images);
  state.mediaRevision += 1;
  renderMessages();
  return images;
}

function renderMessages(older = false) {
  // V2 pages were requested newest first. Reverse the preserved server order,
  // rather than inventing an order for messages that share a timestamp.
  const records = state.version !== 1
    ? [...state.messages.values()].reverse()
    : [...state.messages.values()].sort((a, b) => a.time - b.time);
  const serialized = JSON.stringify([getLanguage(), records, state.mediaRevision]);
  $("older-messages").hidden = !state.messageCursor;
  if (serialized === state.lastRender) return;
  state.lastRender = serialized;
  const scroll = $("conversation-scroll");
  const beforeHeight = scroll.scrollHeight;
  const beforeTop = scroll.scrollTop;
  const nearBottom = beforeHeight - beforeTop - scroll.clientHeight < 120;
  const target = $("message-list");
  if (!records.length) {
    target.replaceChildren(uiNode("p", "sidebar-hint", "No messages."));
  } else renderConversation(target, records, { media: state.media, loadMedia: loadMessageImages });
  if (older) scroll.scrollTop = beforeTop + (scroll.scrollHeight - beforeHeight);
  else if (nearBottom || beforeHeight <= scroll.clientHeight + 20) scroll.scrollTop = scroll.scrollHeight;
  else scroll.scrollTop = beforeTop;
}

async function loadMessages(older = false) {
  if (!state.session || !state.device?.online || state.view !== "workspace" || document.hidden) return;
  const scope = state.scope;
  if (state.messagesBusy === scope) return;
  state.messagesBusy = scope;
  const read = workspaceRead("messages", older ? ["older", state.messageCursor] : ["current", state.messagePages]);
  $("older-messages").disabled = true;
  try {
    const merged = older ? new Map(state.messages) : new Map();
    let cursor = older ? state.messageCursor : null;
    const seen = new Set();
    if (cursor) seen.add(cursor);
    const wantedPages = older ? 1 : state.messagePages;
    let loadedPages = 0;
    for (let pageIndex = 0; pageIndex < wantedPages; pageIndex += 1) {
      const response = await relay(operation(state.version, "messages", {
        sessionID: state.session.id, directory: state.session.directory || projectDirectory(state.project), cursor,
      }));
      if (scope !== state.scope) return;
      const page = collectionPage(response);
      for (let index = 0; index < page.items.length; index += 1) {
        const message = messageInfo(page.items[index], pageIndex * 50 + index);
        merged.set(message.id, message);
      }
      loadedPages += 1;
      cursor = page.next;
      if (!cursor || state.version === 1) break;
      if (seen.has(cursor)) throw new Error("OpenCode returned a repeated pagination cursor.");
      seen.add(cursor);
    }
    state.messages = merged;
    state.messageCursor = cursor;
    state.messagePages = older ? state.messagePages + loadedPages : loadedPages;
    if (older) state.olderLoaded = true;
    renderMessages(older);
    renderModelPicker();
    state.lastUpdated = Date.now();
    bindText($("sync-status"), "Updated {time}", { time: new Date(state.lastUpdated).toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit", second: "2-digit" }) });
    completedWorkspaceRead(read);
  } catch (error) {
    if (scope !== state.scope) return;
    throw failedWorkspaceRead(error, read);
  } finally {
    if (state.messagesBusy === scope) state.messagesBusy = null;
    $("older-messages").disabled = false;
  }
}

async function refreshConversation() {
  if (!state.session) return;
  void refreshSessionActivity(true);
  void questionsView?.load();
  // Both reads replace their local snapshot while keeping drafts/disclosures.
  await loadSessionDetails(true);
  await loadMessages();
}

function updateComposer() {
  const connected = Boolean(state.session && state.device?.online && !state.device.revoked && state.version);
  const enabled = connected && state.session._codexDirectInput !== false && (state.version !== 3 || state.session._codexAttached === true);
  $("composer-form").setAttribute("aria-busy", String(state.promptBusy));
  $("prompt-input").disabled = !enabled || state.sessionAction?.kind === "delete";
  $("send-button").disabled = !enabled || state.promptBusy || Boolean(state.modelBusy || state.sessionAction || state.exportBusy) || questionsView?.waiting() || state.uncertainModels.has(draftKey()) || !$("prompt-input").value.trim();
  $("abort-button").disabled = !enabled || Boolean(state.exportBusy);
  $("new-chat-button").disabled = !state.project || !state.device?.online || state.creating || Boolean(state.exportBusy) || (state.version === 3 && state.archived);
  bindText($("composer-hint"), questionsView?.waiting() ? "Answer the pending question to continue." : state.promptBusy ? state.version === 3 ? "Waiting for Codex to accept the message…" : "Waiting for OpenCode to accept the message…" : enabled ? "Ctrl / ⌘ + Enter to send" : connected && state.version === 3 ? state.archived ? "Archived Codex history. Restore this conversation in Codex to continue it." : "History only. Open this conversation in Codex on the paired computer with its original environment, then select it here again." : "Connect this computer to send a message.");
  $("composer-hint").dataset.important = String(state.promptBusy || questionsView?.waiting() || !enabled);
  $("conversation-actions-menu").hidden = !state.session;
  for (const id of ["rename-session-button", "delete-session-button"]) {
    $(id).hidden = !state.session;
    $(id).disabled = !enabled || !conversationControlsAvailable() || Boolean(state.sessionAction || state.modelBusy || state.promptBusy || state.exportBusy);
    $(id).title = conversationControlsAvailable() ? "" : t("Update this computer's MiniCodeBridge connector to use conversation controls.");
  }
  bindText($("delete-session-button"), state.sessionAction?.kind === "delete" ? "Deleting…" : "Delete");
  $("export-session-button").hidden = !state.session;
  $("export-session-button").disabled = !state.exportBusy && (!connected || Boolean(state.sessionAction || state.modelBusy || state.promptBusy || state.creating));
  bindText($("export-session-button"), state.exportBusy ? "Cancel export" : "Export JSON");
  renderModelPicker();
  workspaceLayout?.refreshComposer();
}

function exportProgress(pending) {
  if (state.exportBusy !== pending || pending.scope !== state.scope) return;
  notice("workspace-notice", message("Exporting conversation: {count} messages loaded…", {
    count: pending.progress.toLocaleString(getLocale()),
  }));
}

function cancelExport(showNotice = true) {
  const pending = state.exportBusy;
  if (!pending) return;
  state.exportBusy = null;
  pending.controller.abort();
  // An in-flight local read keeps its device queue slot until it finishes.
  // Cancelling the browser collection must never dispatch a second RPC early.
  if (showNotice && pending.scope === state.scope) notice("workspace-notice", "Export cancelled.");
  updateComposer();
}

async function exportConversation() {
  if (state.exportBusy) { cancelExport(); return; }
  if (!state.session || !state.device?.online || state.device.revoked || !state.version || state.sessionAction || state.modelBusy || state.promptBusy || state.creating) return;
  const pending = { controller: new AbortController(), scope: state.scope, progress: 0 };
  const deviceID = state.device.id;
  const options = {
    version: state.version, sessionID: state.session.id,
    directory: state.session.directory || projectDirectory(state.project),
    project: state.project, device: state.device,
    signal: pending.controller.signal,
    read: command => relay(command, { deviceID, signal: pending.controller.signal }),
    onProgress: ({ messages }) => { pending.progress = messages; exportProgress(pending); },
  };
  state.exportBusy = pending;
  updateComposer();
  exportProgress(pending);
  try {
    const exported = await collectConversationExport(options);
    if (state.exportBusy !== pending || pending.scope !== state.scope || pending.controller.signal.aborted) return;
    const download = downloadConversationExport(exported);
    state.lastExportCount = exported.snapshot.message_count;
    notice("workspace-notice", message("Conversation exported: {count} messages.", {
      count: state.lastExportCount.toLocaleString(getLocale()),
    }));
    // Report only the initiated local download, never its transcript. This
    // optional counter cannot confirm disk writes and is never retried.
    api("/api/devices/" + encodeURIComponent(deviceID) + "/exports", { method: "POST", timeout: 5000, data: {
      export_id: crypto.randomUUID(), bytes: download.bytes,
      messages: exported.snapshot.message_count, pages: exported.snapshot.page_count,
    } }).catch(() => {});
  } catch (error) {
    if (state.exportBusy !== pending || pending.scope !== state.scope || error.status === 401) return;
    if (error.name === "AbortError") notice("workspace-notice", "Export cancelled.");
    else notice("workspace-notice", message("Could not export conversation: {error}", {
      error: error.translation || message(error.message || "Something went wrong."),
    }), "error");
  } finally {
    if (state.exportBusy === pending) {
      state.exportBusy = null;
      updateComposer();
    }
  }
}

function conversationControlsAvailable() {
  // 0.1.0 connectors deliberately reject the newly exposed operations.
  return Boolean(state.device && state.device.version !== "0.1.0");
}

function modelScope() {
  return state.device && state.project ? JSON.stringify([state.device.id, state.version, state.project.id, state.session?.model?.providerID, state.session?.directory || projectDirectory(state.project)]) : "";
}

function availableModels() {
  return state.modelsFor === modelScope() ? state.models : [];
}

function chronologicalMessages() {
  return state.version !== 1
    ? [...state.messages.values()].reverse()
    : [...state.messages.values()].sort((a, b) => a.time - b.time);
}

function selectedModel() {
  if (!state.session) return null;
  if (state.uncertainModels.has(draftKey())) return null;
  if (state.modelBusy?.key === draftKey()) return state.modelBusy.model;
  if (state.version === 1) return state.modelChoices.get(draftKey()) || null;
  if (state.version === 3 && state.modelChoices.has(draftKey())) return state.modelChoices.get(draftKey());
  return modelReference(state.version, state.session.model);
}

function modelLabel(model) {
  if (!model) return t(state.version === 3 ? "Codex default" : "OpenCode default");
  const found = availableModels().find((item) => item.providerID === model.providerID && item.id === model.id);
  return (found?.name || model.id) + " · " + model.providerID + (model.variant ? " · " + model.variant : "");
}

function renderModelPicker() {
  const select = $("model-select");
  const models = availableModels();
  const current = selectedModel();
  const currentKey = current ? modelKey(current) : "";
  const uncertain = state.uncertainModels.has(draftKey());
  const stamp = JSON.stringify([modelScope(), state.modelsFor, state.modelsRevision, currentKey, state.version, uncertain, getLanguage()]);
  // Updating an open native select would interrupt keyboard/touch selection.
  if (select.dataset.optionsKey !== stamp && (document.activeElement !== select || state.modelBusy)) {
    const placeholder = uiOption(uncertain ? "Model not confirmed" : state.version === 3 ? "Codex default" : "OpenCode default", "");
    placeholder.disabled = state.version === 2 && Boolean(current);
    select.replaceChildren(placeholder);
    const groups = new Map();
    let hasCurrent = !current;
    for (const model of models) {
      if (model.enabled === false) continue;
      let group = groups.get(model.providerID);
      if (!group) {
        group = document.createElement("optgroup");
        group.label = model.providerID;
        groups.set(model.providerID, group);
        select.append(group);
      }
      const key = modelKey(model);
      const option = new Option(model.name || model.id, key);
      group.append(option);
      if (key === currentKey) hasCurrent = true;
    }
    if (current && !hasCurrent) {
      const option = uiOption("{model} (current)", currentKey, { model: modelLabel(current) });
      // The saved model remains visible even if it is absent from the catalog.
      select.add(option);
    }
    select.value = currentKey;
    select.dataset.optionsKey = stamp;
  }
  const usable = Boolean(state.session && state.device?.online && !state.device.revoked && conversationControlsAvailable());
  select.disabled = !usable || Boolean(state.modelsBusy || state.modelBusy || state.sessionAction || state.promptBusy || state.exportBusy) || !models.some((model) => model.enabled !== false);
  $("model-refresh").disabled = !usable || Boolean(state.modelsBusy || state.modelBusy || state.sessionAction);
  const status = $("model-status");
  status.classList.toggle("model-error", Boolean(state.modelError || uncertain));
  status.dataset.statusImportant = String(Boolean(state.modelError || uncertain || state.modelsBusy || state.modelBusy || (state.session && !conversationControlsAvailable())));
  let text;
  if (!state.session) text = "Choose a conversation to see its model.";
  else if (!conversationControlsAvailable()) text = "Update this computer's MiniCodeBridge connector to enable model and conversation controls.";
  else if (state.modelBusy) text = uncertain ? "Checking the session model in OpenCode…" : "Saving model in OpenCode…";
  else if (uncertain) text = "The session model could not be confirmed. Refresh the conversation before sending a message.";
  else if (state.modelsBusy) text = "Loading models from this computer…";
  else if (state.modelError) text = state.modelError;
  else if (current) text = state.version === 1 || state.version === 3 ? message("Selected for your next message · {model}", { model: modelLabel(current) }) : message("Session model · {model}", { model: modelLabel(current) });
  else {
    const last = sessionModel(state.version, state.session, chronologicalMessages());
    text = last ? message(state.version === 3 ? "Codex default · Last used: {model}" : "OpenCode default · Last used: {model}", { model: modelLabel(last) }) : state.version === 3 ? "Codex will choose its configured default model." : "OpenCode will choose its configured default model.";
  }
  bindText(status, text);
  workspaceLayout?.refreshModelStatus();
}

async function loadModels(force = false) {
  if (!state.session || !state.device?.online || !conversationControlsAvailable()) { renderModelPicker(); return; }
  const key = modelScope();
  if (!key || (!force && state.modelsFor === key) || state.modelsBusy?.key === key) { renderModelPicker(); return; }
  const pending = { key };
  state.modelsBusy = pending;
  state.modelError = "";
  renderModelPicker();
  try {
    const version = state.version;
    const response = await relay(operation(version, "models", { directory: state.session.directory || projectDirectory(state.project), providerID: state.session.model?.providerID }), {
      deviceID: state.device.id, signal: null,
    });
    if (modelScope() !== key) return;
    state.models = modelCatalog(version, response);
    state.modelsFor = key;
    state.modelsRevision += 1;
    if (!state.models.some((model) => model.enabled !== false)) state.modelError = state.version === 3 ? "No available models were reported. Configure a provider in Codex on this computer, then refresh models." : "No available models were reported. Configure a provider in local OpenCode, then refresh models.";
  } catch (error) {
    if (modelScope() !== key || error.name === "AbortError" || error.status === 401) return;
    state.modelError = error.status === 403
      ? "Model access was rejected. Update this computer's MiniCodeBridge connector and refresh models."
      : message("Could not load models: {error}", { error: error.translation || message(error.message) });
  } finally {
    if (state.modelsBusy === pending) state.modelsBusy = null;
    renderModelPicker();
  }
}

async function loadSessionDetails(force = false) {
  if (!state.session || !state.device?.online) return false;
  const scope = state.scope;
  const revision = state.sessionRevision;
  if (!force && state.detailBusy?.scope === scope) return false;
  const pending = { scope };
  state.detailBusy = pending;
  const read = workspaceRead("session-details");
  const id = state.session.id;
  const key = draftKey();
  try {
    const response = await relay(operation(state.version, "session", {
      sessionID: id, directory: state.session.directory || projectDirectory(state.project),
    }));
    if (scope !== state.scope || revision !== state.sessionRevision || state.session?.id !== id) return false;
    // A detail reply may update this record, but may never select another one.
    const current = sessionInfo(response, id);
    if (state.version === 3) current._codexAttached = state.session._codexAttached === true;
    if (!isMainSession(current)) {
      state.sessions = state.sessions.filter((session) => session.id !== id);
      clearChildSelection();
      return false;
    }
    state.session = current;
    syncQuestionsContext();
    if (state.uncertainModels.delete(key)) state.modelError = "";
    state.sessions = state.sessions.map((session) => session.id === id ? current : session);
    rawText($("conversation-title"), current.title);
    setDocumentTitle(current.title);
    renderSessions();
    updateComposer();
    completedWorkspaceRead(read);
    void refreshSessionActivity();
    if (state.modelsFor !== modelScope()) await loadModels();
    return true;
  } catch (error) {
    if (scope !== state.scope || revision !== state.sessionRevision || error.name === "AbortError") return false;
    if (error.status === 404) {
      nextScope();
      resetConversation();
      state.sessions = state.sessions.filter((session) => session.id !== id);
      renderSessions();
      empty("This conversation is no longer available.", "Refresh the conversation list.");
    } else if (!state.uncertainModels.has(key)) handleError(failedWorkspaceRead(error, read), "workspace-notice");
    return false;
  } finally { if (state.detailBusy === pending) state.detailBusy = null; }
}

async function refreshModels() {
  const scope = state.scope;
  await loadSessionDetails(true);
  if (scope === state.scope) await loadModels(true);
}

function mutationOutcomeUnknown(error) {
  return !error.status || error.status === 408 || error.status >= 500;
}

function mutationError(error, action) {
  if (mutationOutcomeUnknown(error)) {
    return "The operation result could not be confirmed. Refresh the conversation before trying again.";
  }
  if (error.status === 403) return "OpenCode rejected the operation. Check access and update this computer's MiniCodeBridge connector.";
  return error.translation || error.message || "The operation failed.";
}

async function changeModel() {
  if (!state.session || !state.device?.online || state.modelBusy || state.sessionAction || state.promptBusy || state.exportBusy) return;
  const value = $("model-select").value;
  const model = availableModels().find((item) => item.enabled !== false && modelKey(item) === value);
  if (value && !model) { renderModelPicker(); return; }
  const chosen = model ? { id: model.id, providerID: model.providerID } : null;
  const key = draftKey();
  if (state.version === 1 || state.version === 3) {
    state.modelChoices.set(key, chosen);
    state.modelError = "";
    updateComposer();
    return;
  }
  if (!chosen) { renderModelPicker(); return; }
  const scope = state.scope;
  const deviceID = state.device.id;
  const projectID = state.project.id;
  const pending = { key, model: chosen };
  state.modelBusy = pending;
  state.modelError = "";
  updateComposer();
  try {
    await relay(operation(state.version, "model", { sessionID: state.session.id, model: chosen }), {
      deviceID, signal: null,
    });
    invalidateSessionReads(deviceID, projectID);
    if (scope !== state.scope) return;
    state.session = { ...state.session, model: chosen };
    state.sessions = state.sessions.map((session) => session.id === state.session.id ? state.session : session);
    await loadSessionDetails(true);
  } catch (error) {
    if (mutationOutcomeUnknown(error)) {
      invalidateSessionReads(deviceID, projectID);
      state.uncertainModels.add(key);
      if (scope === state.scope) {
        updateComposer();
        // A read can reconcile an unknown result. The mutation is never replayed.
        await loadSessionDetails(true);
      }
    } else if (scope === state.scope) state.modelError = mutationError(error, "model change");
  } finally {
    if (state.modelBusy === pending) state.modelBusy = null;
    $("model-select").dataset.optionsKey = "";
    $("model-select").blur();
    updateComposer();
  }
}

function openRenameDialog() {
  if (!state.session || !state.device?.online || !conversationControlsAvailable() || state.sessionAction || state.modelBusy || state.promptBusy || state.exportBusy) return;
  state.renameTarget = {
    id: state.session.id, deviceID: state.device.id, scope: state.scope, version: state.version,
    projectID: state.project.id,
    directory: state.session.directory || projectDirectory(state.project),
  };
  $("rename-input").value = state.session.title;
  notice("rename-notice");
  $("rename-dialog").showModal();
  $("rename-input").focus();
  $("rename-input").select();
}

async function renameConversation(event) {
  event.preventDefault();
  const target = state.renameTarget;
  const title = $("rename-input").value.trim();
  if (!target || state.sessionAction || state.exportBusy) return;
  if (!title) { notice("rename-notice", "Enter a conversation name.", "error"); $("rename-input").focus(); return; }
  if (target.scope !== state.scope || target.id !== state.session?.id || !state.device?.online) {
    notice("rename-notice", "The selected conversation changed or the computer disconnected. Close this dialog and try again.", "error");
    return;
  }
  const pending = { kind: "rename", id: target.id };
  state.sessionAction = pending;
  for (const control of $("rename-form").querySelectorAll("input, button")) control.disabled = true;
  bindText($("rename-submit"), "Saving…");
  updateComposer();
  try {
    await relay(operation(target.version, "rename", { sessionID: target.id, directory: target.directory, title }), {
      deviceID: target.deviceID, signal: null,
    });
    invalidateSessionReads(target.deviceID, target.projectID);
    if (target.scope !== state.scope) { $("rename-dialog").close(); return; }
    state.session = { ...state.session, title };
    state.sessions = state.sessions.map((session) => session.id === target.id ? { ...session, title } : session);
    rawText($("conversation-title"), title);
    setDocumentTitle(title);
    renderSessions();
    $("rename-dialog").close();
    await loadSessionDetails(true);
  } catch (error) { notice("rename-notice", mutationError(error, "rename"), "error"); }
  finally {
    if (state.sessionAction === pending) state.sessionAction = null;
    for (const control of $("rename-form").querySelectorAll("input, button")) control.disabled = false;
    bindText($("rename-submit"), "Save name");
    updateComposer();
  }
}

async function deleteConversation() {
  if (!state.session || !state.device?.online || !conversationControlsAvailable() || state.sessionAction || state.modelBusy || state.promptBusy || state.exportBusy) return;
  const target = { ...state.session };
  const scope = state.scope;
  const deviceID = state.device.id;
  const projectID = state.project.id;
  const version = state.version;
  const directory = target.directory || projectDirectory(state.project);
  const approved = await confirmAction("Delete conversation?", message(state.version === 3 ? "Delete “{title}” from Codex? This removes its chat history and cannot be undone." : "Delete “{title}” and its child conversations from local OpenCode? This removes their chat history and cannot be undone.", { title: target.title }), "Delete conversation");
  if (!approved || scope !== state.scope || state.session?.id !== target.id || !state.device?.online || state.exportBusy) return;
  const pending = { kind: "delete", id: target.id };
  state.sessionAction = pending;
  updateComposer();
  try {
    await relay(operation(version, "delete", { sessionID: target.id, directory }), { deviceID, signal: null });
    invalidateSessionReads(deviceID, projectID);
    if (scope !== state.scope) return;
    const removed = new Set([target.id]);
    let count;
    do {
      count = removed.size;
      for (const session of state.sessions) if (removed.has(session.parentID)) removed.add(session.id);
    } while (removed.size !== count);
    nextScope();
    for (const id of removed) {
      state.drafts.delete(draftKey(deviceID, id));
      state.modelChoices.delete(draftKey(deviceID, id));
      state.uncertainModels.delete(draftKey(deviceID, id));
    }
    resetConversation();
    state.sessions = state.sessions.filter((session) => !removed.has(session.id));
    renderSessions();
    empty("Conversation deleted.");
    await loadSessions();
  } catch (error) {
    if (scope === state.scope) notice("workspace-notice", mutationError(error, "deletion"), "error");
  } finally {
    if (state.sessionAction === pending) state.sessionAction = null;
    updateComposer();
  }
}

async function createConversation(localDirectory = null) {
  if (!state.project || state.creating || state.exportBusy) return;
  if (state.version === 3 && typeof localDirectory !== "string") {
    state.codexCreateTarget = { scope: state.scope, deviceID: state.device.id, projectID: state.project.id };
    $("codex-create-directory").value = projectDirectory(state.project);
    bindText($("codex-create-description"), "The new conversation will execute locally on {computer}. Enter a directory on that computer. Create remote conversations in Codex, then refresh this list.", { computer: state.device.name });
    notice("codex-create-notice");
    $("codex-create-dialog").showModal();
    $("codex-create-directory").focus();
    return;
  }
  if (state.version === 3 && (state.codexCreateTarget?.scope !== state.scope || state.codexCreateTarget.deviceID !== state.device.id || state.codexCreateTarget.projectID !== state.project.id)) return;
  const scope = state.scope;
  const deviceID = state.device.id;
  const projectID = state.project.id;
  const codex = state.version === 3;
  const command = operation(state.version, "create", { directory: state.version === 3 ? localDirectory : projectDirectory(state.project), projectID: state.project.id });
  state.creating = true;
  if (codex) for (const control of $("codex-create-form").elements) control.disabled = true;
  updateComposer();
  try {
    const response = await relay(command, { deviceID, signal: null });
    invalidateSessionReads(deviceID, projectID);
    if (scope !== state.scope) return;
    const session = sessionInfo(response);
    if (codex) $("codex-create-dialog").close();
    if (!isMainSession(session)) throw new Error(codex ? "Codex returned a subconversation instead of a main conversation. Refresh the list before trying again." : "OpenCode returned a subconversation instead of a main conversation. Refresh the list before trying again.");
    state.sessions = [session, ...state.sessions.filter((current) => current.id !== session.id)];
    await selectSession(session);
    $("prompt-input").focus();
  } catch (error) { if (scope === state.scope) handleError(error, codex && $("codex-create-dialog").open ? "codex-create-notice" : "workspace-notice"); }
  finally { state.creating = false; if (codex) for (const control of $("codex-create-form").elements) control.disabled = false; updateComposer(); }
}

function randomMessageID() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return "msg_bridge_" + Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
}

async function sendMessage(event) {
  event.preventDefault();
  const text = $("prompt-input").value;
  if (!text.trim() || !state.session || state.promptBusy || state.modelBusy || state.sessionAction || state.exportBusy || questionsView?.waiting() || state.uncertainModels.has(draftKey()) || !state.device?.online || state.session._codexDirectInput === false || (state.version === 3 && state.session._codexAttached !== true)) return;
  const scope = state.scope;
  const deviceID = state.device.id;
  const key = draftKey();
  const activityTarget = { context: sessionActivityScope(), directory: sessionActivityDirectory(state.session) };
  const messageID = state.retryCandidate?.key === key && state.retryCandidate.text === text ? state.retryCandidate.id : randomMessageID();
  const command = operation(state.version, "prompt", {
    sessionID: state.session.id, directory: state.session.directory || projectDirectory(state.project),
    text, messageID, ...((state.version === 1 || state.version === 3) && state.modelChoices.get(key) ? { model: state.modelChoices.get(key) } : {}),
  });
  state.promptBusy = true;
  invalidateSessionActivity(activityTarget);
  state.retryCandidate = { key, text, id: messageID };
  updateComposer();
  notice("workspace-notice");
  try {
    await relay(command, { deviceID, signal: null });
    state.drafts.delete(key);
    if (scope !== state.scope) return;
    if ($("prompt-input").value === text) $("prompt-input").value = "";
    state.retryCandidate = null;
    notice("workspace-notice", state.version === 3 ? "Codex accepted your message. The conversation updates automatically." : "OpenCode accepted your message. The conversation updates automatically.");
    await loadMessages();
  } catch (error) {
    if (scope !== state.scope) return;
    if (!error.status || [502, 503, 504].includes(error.status)) {
      notice("workspace-notice", "Delivery could not be confirmed. Refresh the conversation and check whether your message arrived before sending it again. Your draft has been kept.", "warning");
    } else handleError(error, "workspace-notice");
  } finally {
    state.promptBusy = false;
    if (activityTarget.context === sessionActivityScope()) {
      invalidateSessionActivity(activityTarget);
      void refreshSessionActivity(true);
    }
    updateComposer();
  }
}

async function abortConversation() {
  if (!state.session || !state.device?.online || state.exportBusy) return;
  const scope = state.scope;
  const activityTarget = { context: sessionActivityScope(), directory: sessionActivityDirectory(state.session) };
  invalidateSessionActivity(activityTarget);
  $("abort-button").disabled = true;
  try {
    await relay(operation(state.version, "abort", {
      sessionID: state.session.id, directory: state.session.directory || projectDirectory(state.project),
    }), { deviceID: state.device.id, signal: null });
    if (scope !== state.scope) return;
    notice("workspace-notice", state.version === 3 ? "The stop request was accepted by Codex." : "The stop request was accepted by OpenCode.");
    await loadMessages();
  } catch (error) {
    if (scope === state.scope) handleError(error, "workspace-notice");
  } finally {
    if (activityTarget.context === sessionActivityScope()) {
      invalidateSessionActivity(activityTarget);
      void refreshSessionActivity(true);
    }
    updateComposer();
  }
}

function confirmAction(title, description, acceptLabel) {
  return new Promise((resolve) => {
    const dialog = $("confirm-dialog");
    const returnFocus = document.activeElement;
    bindText($("confirm-title"), title);
    bindText($("confirm-description"), description);
    bindText($("confirm-accept"), acceptLabel);
    const finish = approved => {
      cleanup();
      dialog.close();
      workspaceLayout?.focusControl(returnFocus);
      resolve(approved);
    };
    const accept = () => finish(true);
    const cancel = event => { event?.preventDefault(); finish(false); };
    const cleanup = () => {
      $("confirm-accept").removeEventListener("click", accept);
      $("confirm-cancel").removeEventListener("click", cancel);
      dialog.removeEventListener("cancel", cancel);
    };
    $("confirm-accept").addEventListener("click", accept);
    $("confirm-cancel").addEventListener("click", cancel);
    dialog.addEventListener("cancel", cancel);
    dialog.showModal();
  });
}

function updatePairingExpiry() {
  if (!state.pairingExpiry) return;
  const remaining = Math.ceil(state.pairingExpiry - Date.now() / 1000);
  if (remaining <= 0) {
    bindText($("pairing-expiry"), "This code has expired. Generate a new code to continue.");
    $("copy-pairing").disabled = true;
    $("pairing-code").value = "";
    clearInterval(state.pairingTimer);
    return;
  }
  bindText($("pairing-expiry"), "Single use · Expires in {time}", { time: Math.floor(remaining / 60).toLocaleString(getLocale()) + ":" + String(remaining % 60).padStart(2, "0") });
}

async function generatePairingCode() {
  if (state.pairingBusy) return;
  state.pairingBusy = true;
  state.pairingExpiry = 0;
  clearInterval(state.pairingTimer);
  $("pairing-code").value = t("Generating…");
  $("copy-pairing").disabled = true;
  $("new-pairing-code").disabled = true;
  notice("pairing-notice");
  bindText($("pairing-expiry"), "Preparing a one-time code…");
  try {
    const payload = await api("/api/pairing-codes", { method: "POST", data: {} });
    if (!$("pairing-dialog").open) return;
    $("pairing-code").value = payload.code;
    state.pairingExpiry = milliseconds(payload.expires_at) / 1000;
    $("copy-pairing").disabled = false;
    updatePairingExpiry();
    state.pairingTimer = setInterval(updatePairingExpiry, 1000);
  } catch (error) {
    $("pairing-code").value = "";
    bindText($("pairing-expiry"), "Could not generate a pairing code.");
    handleError(error, "pairing-notice");
  } finally {
    state.pairingBusy = false;
    $("new-pairing-code").disabled = false;
  }
}

function openPairing(event) {
  pairingFocusTarget = event?.currentTarget || document.activeElement;
  $("pairing-server").value = window.location.origin;
  $("pairing-dialog").showModal();
  generatePairingCode().catch((e) => handleError(e, "pairing-notice"));
}

async function loadUsers() {
  if (!state.me?.is_admin) return;
  const payload = await api("/api/admin/users");
  const list = $("users-list");
  list.replaceChildren();
  for (const user of payload.users || []) {
    const row = node("div", "user-row");
    const info = node("div");
    const name = node("p", "user-name", user.username);
    if (user.id === state.me.id) name.append(" · ", uiNode("span", "", "You"));
    const metadata = node("p", "user-meta");
    metadata.append(uiNode("span", "", user.is_admin ? "Administrator" : "User"), " · ", uiNode("span", "", user.active ? "Active" : "Disabled"));
    info.append(name, metadata);
    const toggle = uiNode("button", "button " + (user.active ? "ghost" : "secondary"), user.active ? "Disable" : "Enable");
    toggle.disabled = user.id === state.me.id;
    if (toggle.disabled) {
      toggle.dataset.i18nTitle = "You cannot disable the account you are using.";
      toggle.title = t(toggle.dataset.i18nTitle);
    }
    toggle.addEventListener("click", async () => {
      if (user.active && !await confirmAction("Disable this account?", message("{username} will lose access to this server and their connected computers.", { username: user.username }), "Disable account")) return;
      toggle.disabled = true;
      try {
        await api("/api/admin/users/" + encodeURIComponent(user.id), { method: "PATCH", data: { active: !user.active } });
        await loadUsers();
      } catch (error) { toggle.disabled = false; handleError(error); }
    });
    row.append(info, toggle);
    list.append(row);
  }
}

async function createUser(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    await api("/api/admin/users", { method: "POST", data: {
      username: $("new-username").value.trim(), password: $("new-password").value,
      is_admin: $("new-role").value === "admin",
    } });
    form.reset();
    announce("");
    await loadUsers();
  } catch (error) { handleError(error); }
  finally { button.disabled = false; }
}

function clearPasswordForm() {
  $("password-form").reset();
  for (const input of $("password-form").querySelectorAll('input[type="password"]')) {
    input.value = "";
    input.removeAttribute("aria-invalid");
  }
  notice("password-notice");
}

function passwordNotice(message, error = false, field = null) {
  const target = $("password-notice");
  target.setAttribute("role", error ? "alert" : "status");
  target.setAttribute("aria-live", error ? "assertive" : "polite");
  notice("password-notice", message, error ? "error" : "");
  if (field) { $(field).setAttribute("aria-invalid", "true"); $(field).focus(); }
  else if (error) target.focus();
}

function openPasswordDialog() {
  if (!state.me || state.passwordBusy) return;
  clearPasswordForm();
  $("password-username").value = state.me.username;
  $("password-dialog").showModal();
  $("current-account-password").focus();
}

async function changePassword(event) {
  event.preventDefault();
  if (state.passwordBusy) return;
  for (const input of $("password-form").querySelectorAll('input[type="password"]')) input.removeAttribute("aria-invalid");
  const current = $("current-account-password").value;
  const password = $("new-account-password").value;
  const confirmation = $("confirm-account-password").value;
  if (!current) {
    passwordNotice("Enter your current password.", true, "current-account-password");
    return;
  }
  if (!password) {
    passwordNotice("Enter a new password.", true, "new-account-password");
    return;
  }
  if (password !== confirmation) {
    passwordNotice("The new passwords do not match. Enter the same password twice.", true, "confirm-account-password");
    return;
  }
  state.passwordBusy = true;
  updateManagementActivity();
  resetSessionActivity();
  cancelExport(false);
  $("password-form").setAttribute("aria-busy", "true");
  for (const control of $("password-form").querySelectorAll("input, button")) control.disabled = true;
  $("close-password").disabled = true;
  bindText($("password-submit"), "Changing…");
  passwordNotice("Changing your password…");
  const resumeEvents = Boolean(state.source);
  state.source?.close();
  state.source = null;
  clearTimeout(state.eventTimer);
  let navigating = false;
  try {
    const result = await api("/api/me/password", { method: "POST", data: {
      current_password: current, new_password: password, confirm_password: confirmation,
    } });
    if (result.changed !== true || result.reauthenticate !== true) {
      throw new Error("The result could not be confirmed. Try signing in with your new password before changing it again.");
    }
    navigating = true;
    clearPasswordForm();
    state.csrf = "";
    state.me = null;
    $("password-dialog").close();
    // A concurrent revoked-session response may clear the success flash cookie.
    // This constant marker preserves the notice without putting secrets in a URL.
    window.location.assign("/login?password_changed=1");
  } catch (error) {
    if (error.status === 401) {
      navigating = true;
      clearPasswordForm();
      $("password-dialog").close();
      window.location.assign("/login");
      return;
    }
    const message = error.status === 504 || error instanceof TypeError
      ? "The result could not be confirmed. Try signing in with your new password before changing it again."
      : error.translation || error.message || "Your password could not be changed. Please try again.";
    passwordNotice(message, true);
  } finally {
    if (!navigating) {
      state.passwordBusy = false;
      updateManagementActivity();
      $("password-form").removeAttribute("aria-busy");
      for (const control of $("password-form").querySelectorAll("input, button")) control.disabled = false;
      $("close-password").disabled = false;
      bindText($("password-submit"), "Change password");
      if (resumeEvents && state.device && !state.device.revoked) startEvents(state.device.id);
    }
  }
}

async function applySavedConversation(saved) {
  // Restore only identities that the refreshed computer still reports.  A
  // stored identifier is a hint, never an authorization: every read below uses
  // the ordinary selection path and the connector's own allowlists.
  if (!saved || !state.device || state.device.id !== saved.deviceID || !state.device.online) return;
  if (saved.service !== state.service) return;
  const scope = state.scope;
  if (state.service === "codex" && saved.archived) {
    state.archived = true;
    $("archived-sessions").checked = true;
  }
  if (saved.projectID && state.projects.some(project => project.id === saved.projectID) && state.project?.id !== saved.projectID) {
    await selectProject(saved.projectID);
    if (scope !== state.scope || state.device?.id !== saved.deviceID) return;
  }
  if (!state.project) return;
  const session = state.sessions.find(item => item.id === saved.sessionID && isMainSession(item));
  if (session) await selectSession(session);
}

async function restoreSelection() {
  const saved = savedSelection();
  if (!saved?.deviceID || state.device || !state.me) return;
  if (!availableDevices().some(device => device.id === saved.deviceID)) return;
  await selectDevice(saved.deviceID, saved.service);
  await applySavedConversation(saved);
}

function bindEvents() {
  document.addEventListener("mcb:languagechange", () => {
    // Translate presentation in place: do not reset selection, drafts, controls
    // or in-flight operations, and do not request new OpenCode mutations.
    $("device-count").textContent = availableDevices().length.toLocaleString(getLocale());
    $("session-count").textContent = state.sessions.filter(isMainSession).length.toLocaleString(getLocale()) + (state.sessionCursor ? "+" : "");
    for (const element of document.querySelectorAll("[data-date-value]")) {
      element.textContent = dateLabel(JSON.parse(element.dataset.dateValue), element.dataset.dateDetailed === "true");
    }
    if ($("sync-status").dataset.i18n === "Updated {time}" && state.lastUpdated) {
      bindText($("sync-status"), "Updated {time}", { time: new Date(state.lastUpdated).toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit", second: "2-digit" }) });
    }
    if (state.pairingBusy) $("pairing-code").value = t("Generating…");
    if (state.pairingExpiry) updatePairingExpiry();
    if (state.session) renderMessages();
    if (state.exportBusy) exportProgress(state.exportBusy);
    else if ($("workspace-notice").dataset.i18n === "Conversation exported: {count} messages." && state.lastExportCount !== null) {
      bindText($("workspace-notice"), "Conversation exported: {count} messages.", { count: state.lastExportCount.toLocaleString(getLocale()) });
    }
    updateComposer();
  });
  for (const button of document.querySelectorAll("[data-view]")) button.addEventListener("click", () => showView(button.dataset.view));
  for (const id of ["add-computer-sidebar", "add-computer-button", "empty-add-button"]) $(id).addEventListener("click", openPairing);
  $("codex-create-form").addEventListener("submit", event => { event.preventDefault(); createConversation($("codex-create-directory").value.trim()); });
  $("codex-create-cancel").addEventListener("click", () => { if (!state.creating) $("codex-create-dialog").close(); });
  $("codex-create-dialog").addEventListener("cancel", event => { if (state.creating) event.preventDefault(); });
  $("codex-create-dialog").addEventListener("close", () => { state.codexCreateTarget = null; });
  $("service-select").addEventListener("change", () => { selectDevice(state.device?.id || "", $("service-select").value).catch(error => handleError(error, "workspace-notice")); });
  $("archived-sessions").addEventListener("change", () => {
    state.archived = $("archived-sessions").checked;
    selectProject(state.project?.id || "").catch(error => handleError(error, "workspace-notice"));
  });
  $("device-select").addEventListener("change", (event) => selectDevice(event.target.value).catch((e) => handleError(e, "workspace-notice")));
  $("project-select").addEventListener("change", (event) => selectProject(event.target.value).catch((e) => handleError(e, "workspace-notice")));
  $("session-search").addEventListener("input", renderSessions);
  $("more-sessions").addEventListener("click", () => loadSessions(true).catch((e) => handleError(e, "workspace-notice")));
  $("older-messages").addEventListener("click", () => loadMessages(true).catch((e) => handleError(e, "workspace-notice")));
  $("new-chat-button").addEventListener("click", createConversation);
  $("refresh-chat-button").addEventListener("click", () => refreshConversation().catch((e) => handleError(e, "workspace-notice")));
  $("export-session-button").addEventListener("click", exportConversation);
  $("rename-session-button").addEventListener("click", openRenameDialog);
  $("delete-session-button").addEventListener("click", deleteConversation);
  $("rename-form").addEventListener("submit", renameConversation);
  $("rename-cancel").addEventListener("click", () => { if (!state.sessionAction) $("rename-dialog").close(); });
  $("rename-dialog").addEventListener("cancel", (event) => { if (state.sessionAction?.kind === "rename") event.preventDefault(); });
  $("rename-dialog").addEventListener("close", () => { state.renameTarget = null; workspaceLayout?.focusControl("rename-session-button"); });
  $("model-select").addEventListener("change", changeModel);
  $("model-select").addEventListener("blur", renderModelPicker);
  $("model-refresh").addEventListener("click", () => refreshModels().catch((error) => handleError(error, "workspace-notice")));
  $("composer-form").addEventListener("submit", sendMessage);
  $("prompt-input").addEventListener("input", () => { saveDraft(); updateComposer(); });
  $("prompt-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); $("composer-form").requestSubmit(); }
  });
  $("abort-button").addEventListener("click", abortConversation);
  $("close-pairing").addEventListener("click", () => $("pairing-dialog").close());
  $("pairing-dialog").addEventListener("close", () => {
    clearInterval(state.pairingTimer);
    workspaceLayout?.focusControl(pairingFocusTarget);
    state.pairingExpiry = 0;
    $("pairing-code").value = "";
    refreshDevices().catch(handleError);
  });
  $("new-pairing-code").addEventListener("click", generatePairingCode);
  $("copy-pairing").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("pairing-code").value);
      bindText($("copy-pairing"), "Copied");
      setTimeout(() => { bindText($("copy-pairing"), "Copy"); }, 1800);
    } catch {
      $("pairing-code").focus();
      $("pairing-code").select();
      notice("pairing-notice", "Select and copy the code from the field above.");
    }
  });
  $("create-user-form").addEventListener("submit", createUser);
  $("home-preferences-form").addEventListener("submit", saveHomePreferences);
  $("account-button").addEventListener("click", openPasswordDialog);
  $("password-form").addEventListener("submit", changePassword);
  for (const id of ["password-cancel", "close-password"]) $(id).addEventListener("click", () => {
    if (!state.passwordBusy) $("password-dialog").close();
  });
  $("password-dialog").addEventListener("cancel", (event) => { if (state.passwordBusy) event.preventDefault(); });
  $("password-dialog").addEventListener("close", () => { clearPasswordForm(); workspaceLayout?.focusControl("account-button"); });
  for (const input of $("password-form").querySelectorAll('input[type="password"]')) {
    input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
  }
  $("logout-button").addEventListener("click", async () => {
    cancelExport(false);
    automationsView?.setActive(false);
    questionsView?.setActive(false);
    monitoringView?.setActive(null);
    statisticsView?.setActive(false);
    $("logout-button").disabled = true;
    try {
      const response = await fetch("/logout", { method: "POST", headers: { "X-CSRF-Token": state.csrf }, credentials: "same-origin", redirect: "follow" });
      if (!response.ok) throw new Error("Sign out failed. Please try again.");
      state.source?.close();
      window.location.assign("/login");
    } catch (error) { $("logout-button").disabled = false; updateManagementActivity(); handleError(error); }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !state.passwordBusy) {
      resetSessionActivity();
      void refreshSessionActivity(true);
      refreshDevices().catch(handleError);
      if (state.session) refreshConversation().catch((e) => handleError(e, "workspace-notice"));
    }
  });
  window.addEventListener("beforeunload", () => {
    state.source?.close();
    automationsView?.destroy();
    questionsView?.destroy();
    monitoringView?.destroy();
    statisticsView?.destroy();
  });
  window.addEventListener("pagehide", clearPasswordForm);
}

async function start() {
  workspaceLayout = initializeWorkspaceLayout({ document });
  bindEvents();
  statisticsView = createStatisticsView({ api });
  automationsView = createAutomationsView({ relay, confirm: confirmAction });
  monitoringView = createMonitoringView({ api });
  questionsView = createQuestionsView({ relay, confirm: confirmAction, onChange: () => { updateComposer(); updateSessionActivities(); },
    onResolved: ({ deviceID, version }) => {
      if (state.device?.id !== deviceID || state.version !== version) return;
      void refreshSessionActivity(true);
      loadMessages().catch(error => handleError(error, "workspace-notice"));
    } });
  try {
    state.me = await api("/api/me");
    state.csrf = state.me.csrf_token;
    updateManagementActivity();
    rawText($("account-name"), state.me.username);
    $("admin-nav").hidden = !state.me.is_admin;
    $("statistics-nav").hidden = false;
    $("server-statistics").hidden = !state.me.is_admin;
    $("account-button").disabled = false;
    await refreshDevices();
    await restoreSelection();
    await loadRecentConversations();
  } catch (error) { handleError(error); }
  setInterval(() => { if (!document.hidden && !state.passwordBusy) refreshDevices().catch(handleError); }, 10000);
  // Expire badges even while a serialized status request is waiting; requests
  // themselves remain coalesced and bounded to one pass every four seconds.
  setInterval(() => {
    updateSessionActivities();
    if (!document.hidden && !state.passwordBusy && state.view === "workspace") void refreshSessionActivity();
  }, 1000);
  // Authoritative refresh also works while a connector has no event subscription.
  // Mutating requests are never automatically retried.
  setInterval(() => {
    if (!document.hidden && !state.passwordBusy && state.view === "workspace" && state.session) loadMessages().catch((e) => handleError(e, "workspace-notice"));
  }, 3000);
  setInterval(() => {
    if (!document.hidden && !state.passwordBusy && state.view === "workspace" && state.project) {
      loadSessions().then(() => loadSessionDetails()).catch((e) => handleError(e, "workspace-notice"));
    }
  }, 15000);
  setInterval(() => {
    if (!document.hidden && !state.passwordBusy && state.view === "workspace") refreshProjects().catch((e) => handleError(e, "workspace-notice"));
  }, 30000);
}

start();
