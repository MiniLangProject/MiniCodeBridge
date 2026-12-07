import { collectionPage, messageInfo, milliseconds, operation, projectDirectory, projectName, sessionInfo, unwrap } from "./opencode.mjs";
import { DeviceRequestQueue } from "./request-queue.mjs";

const $ = (id) => document.getElementById(id);
const requestQueue = new DeviceRequestQueue();
const state = {
  me: null, csrf: "", view: "workspace", devices: [], device: null, projects: [], project: null,
  sessions: [], session: null, version: 0, sessionCursor: null, messageCursor: null,
  sessionPages: 1, messagePages: 1, projectsBusy: null,
  messages: new Map(), drafts: new Map(), scope: 0, readAbort: new AbortController(),
  deviceBusy: false, sessionsBusy: null, messagesBusy: null, promptBusy: false,
  creating: false, olderLoaded: false, source: null, eventTimer: null, lastRender: "",
  pairingExpiry: 0, pairingTimer: null, pairingBusy: false, retryCandidate: null,
  passwordBusy: false,
};

class APIError extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
}

function node(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== "") element.textContent = text;
  return element;
}

function dateLabel(value, detailed = false) {
  const ms = milliseconds(value);
  if (!ms) return "Not yet connected";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "Unknown time";
  return detailed ? date.toLocaleString() : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function notice(id, message = "", tone = "") {
  const target = $(id);
  target.textContent = message;
  target.hidden = !message;
  target.classList.toggle("notice-error", tone === "error");
  target.classList.toggle("notice-warning", tone === "warning");
}

function announce(message, tone = "error") {
  const target = $("global-notice");
  target.textContent = message;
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
    if (!response.ok) throw new APIError(typeof payload.error === "string" ? payload.error : "Request failed (" + response.status + ").", response.status);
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
      throw new APIError(detail.slice(0, 1000) + " (OpenCode " + envelope.status + ").", envelope.status);
    }
    return payload;
  }, signal);
}

function handleError(error, location = "global-notice") {
  if (error?.name === "AbortError" || error?.status === 401) return;
  if (location === "global-notice") announce(error.message || "Something went wrong.");
  else notice(location, error.message || "Something went wrong.", "error");
}

function draftKey(deviceID = state.device?.id, sessionID = state.session?.id) {
  return deviceID && sessionID ? deviceID + ":" + sessionID : null;
}

function saveDraft() {
  const key = draftKey();
  if (key) state.drafts.set(key, $("prompt-input").value);
}

function nextScope() {
  saveDraft();
  state.scope += 1;
  state.readAbort.abort();
  state.readAbort = new AbortController();
  state.messagesBusy = null;
  state.sessionsBusy = null;
  state.projectsBusy = null;
  clearTimeout(state.eventTimer);
  return state.scope;
}

function resetConversation() {
  state.session = null;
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
  notice("workspace-notice");
  updateComposer();
}

function empty(title, description, canPair = false) {
  $("workspace-empty").hidden = false;
  $("empty-title").textContent = title;
  $("empty-description").textContent = description;
  $("empty-add-button").hidden = !canPair;
  $("message-list").hidden = true;
  $("conversation-title").textContent = state.project ? projectName(state.project) : "Ready when you are.";
  $("conversation-context").textContent = state.device ? state.device.name : "YOUR WORKSPACE";
}

function showView(view) {
  if (view === "admin" && !state.me?.is_admin) return;
  state.view = view;
  for (const name of ["workspace", "devices", "admin"]) $("view-" + name).hidden = name !== view;
  for (const button of document.querySelectorAll("[data-view]")) {
    const active = button.dataset.view === view;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (view === "devices") refreshDevices().catch(handleError);
  if (view === "admin") loadUsers().catch(handleError);
  if (view === "workspace" && state.session) loadMessages().catch((e) => handleError(e, "workspace-notice"));
}

function updateDeviceStatus() {
  const current = state.device;
  const status = $("device-status");
  status.replaceChildren();
  const label = !current ? "No computer selected" : current.revoked ? "Access revoked" : current.online ? "Connected" : "Offline";
  status.append(node("span", "status-dot" + (current?.online && !current.revoked ? " online" : current?.revoked ? " revoked" : "")), node("span", "", label));
  if (!current) $("sync-status").textContent = "Choose a computer";
  else if (!current.online || current.revoked) $("sync-status").textContent = label;
}

function renderDevices() {
  $("device-count").textContent = String(state.devices.filter((d) => !d.revoked).length);
  const select = $("device-select");
  select.replaceChildren(new Option("Select a computer", ""));
  for (const device of state.devices.filter((d) => !d.revoked)) {
    select.add(new Option(device.name + (device.online ? "" : " · Offline"), device.id));
  }
  select.value = state.device && !state.device.revoked ? state.device.id : "";
  updateDeviceStatus();
  const grid = $("devices-grid");
  grid.replaceChildren();
  if (!state.devices.length) {
    const card = node("div", "device-empty");
    card.append(node("h2", "", "Your first computer belongs here."), node("p", "", "Add a computer and pair its MiniLang connector to this account."));
    grid.append(card);
    return;
  }
  for (const device of state.devices) {
    const card = node("article", "device-card");
    const heading = node("div", "device-card-header");
    const name = node("div");
    name.append(node("h2", "", device.name), node("p", "device-platform", device.platform || "Platform not reported"));
    const label = device.revoked ? "Revoked" : device.online ? "Online" : "Offline";
    const badge = node("span", "status-pill " + (device.revoked ? "revoked" : device.online ? "online" : ""), label);
    heading.append(name, badge);
    const details = node("dl", "device-details");
    details.append(node("dt", "", "Last connected"), node("dd", "", dateLabel(device.last_seen, true)));
    const actions = node("div", "device-card-actions");
    const open = node("button", "button secondary", "Open workspace");
    open.disabled = !device.online || device.revoked;
    open.addEventListener("click", () => { showView("workspace"); selectDevice(device.id).catch((e) => handleError(e, "workspace-notice")); });
    actions.append(open);
    if (!device.revoked) {
      const revoke = node("button", "button ghost", "Revoke");
      revoke.addEventListener("click", async () => {
        const approved = await confirmAction("Revoke computer access?", "The connector on " + device.name + " will be disconnected. It will need a new pairing code to connect again.", "Revoke access");
        if (!approved) return;
        revoke.disabled = true;
        try {
          await api("/api/devices/" + encodeURIComponent(device.id) + "/revoke", { method: "POST", data: {} });
          await refreshDevices();
        } catch (error) { revoke.disabled = false; handleError(error); }
      });
      actions.append(revoke);
    }
    card.append(heading, details, actions);
    grid.append(card);
  }
}

async function refreshDevices() {
  if (state.deviceBusy || !state.me || state.passwordBusy) return;
  state.deviceBusy = true;
  try {
    const payload = await api("/api/devices");
    if (state.passwordBusy) return;
    const old = state.device;
    state.devices = Array.isArray(payload.devices) ? payload.devices : [];
    if (old) state.device = state.devices.find((device) => device.id === old.id) || null;
    renderDevices();
    if (old && (!state.device || state.device.revoked || !state.device.online) && old.online) {
      nextScope();
      resetConversation();
      empty("This computer is offline.", "Reconnect the local connector to browse and continue its conversations.");
      $("project-select").disabled = true;
      $("new-chat-button").disabled = true;
      $("session-list").replaceChildren(node("p", "sidebar-hint", "The computer must be online to load its conversations."));
    } else if (old && state.device?.online && !state.device.revoked && !old.online) {
      await selectDevice(state.device.id);
    } else if (!old && state.devices.length === 1 && state.devices[0].online && !state.devices[0].revoked) {
      await selectDevice(state.devices[0].id);
    }
    updateComposer();
  } finally { state.deviceBusy = false; }
}

function startEvents(deviceID) {
  state.source?.close();
  state.source = null;
  if (state.passwordBusy) return;
  const source = new EventSource("/api/devices/" + encodeURIComponent(deviceID) + "/events");
  state.source = source;
  source.addEventListener("opencode", (event) => {
    if (state.device?.id !== deviceID || document.hidden || state.passwordBusy) return;
    clearTimeout(state.eventTimer);
    state.eventTimer = setTimeout(() => {
      if (state.passwordBusy) return;
      loadMessages().catch((e) => handleError(e, "workspace-notice"));
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      const type = payload?.type || payload?.payload?.type || "";
      if (/^session\.(created|updated|renamed|deleted|archived|unarchived|moved|forked)$/.test(type)) {
        loadSessions().catch((e) => handleError(e, "workspace-notice"));
      }
      if (type === "project.updated") refreshProjects().catch((e) => handleError(e, "workspace-notice"));
    }, 400);
  });
  source.addEventListener("resync", () => {
    if (state.device?.id !== deviceID || document.hidden || state.passwordBusy) return;
    if (state.session) refreshConversation().catch((e) => handleError(e, "workspace-notice"));
    else if (state.project) loadSessions().catch((e) => handleError(e, "workspace-notice"));
  });
  source.addEventListener("status", () => refreshDevices().catch(handleError));
  source.onerror = () => {
    if (state.device?.id === deviceID && state.device.online) $("sync-status").textContent = "Reconnecting updates…";
  };
}

async function selectDevice(id) {
  const scope = nextScope();
  state.source?.close();
  state.source = null;
  state.device = state.devices.find((device) => device.id === id && !device.revoked) || null;
  state.project = null;
  state.projects = [];
  state.sessions = [];
  state.version = 0;
  state.sessionCursor = null;
  state.sessionPages = 1;
  resetConversation();
  renderDevices();
  $("project-select").replaceChildren(new Option("Select a project", ""));
  $("project-select").disabled = true;
  $("project-path").textContent = "";
  $("session-search").disabled = true;
  $("session-search").value = "";
  $("new-chat-button").disabled = true;
  renderSessions();
  if (!state.device) {
    empty("Bring your workspace with you.", "Connect a computer to browse your existing OpenCode projects and continue a conversation.", true);
    return;
  }
  startEvents(state.device.id);
  if (!state.device.online) {
    empty("This computer is offline.", "Start the MiniCodeBridge connector on this computer to access its OpenCode conversations.");
    return;
  }
  empty("Opening your workspace…", "Connecting to the OpenCode service on " + state.device.name + ".");
  $("sync-status").textContent = "Connecting to OpenCode…";
  try {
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
  select.replaceChildren(new Option("Select a project", ""));
  for (const project of state.projects) select.add(new Option(projectName(project), project.id));
  select.disabled = !state.projects.length;
  $("sync-status").textContent = "OpenCode " + state.version + " · Connected";
  if (state.projects.length === 1) {
    select.value = state.projects[0].id;
    await selectProject(state.projects[0].id);
  } else {
    empty(state.projects.length ? "Choose a project." : "No projects found.", state.projects.length ? "Your local OpenCode projects are available in the project menu." : "Open a project in OpenCode on this computer, then select the computer again to refresh.");
  }
}

async function refreshProjects() {
  if (!state.version || !state.device?.online || state.view !== "workspace") return;
  const scope = state.scope;
  if (state.projectsBusy === scope) return;
  state.projectsBusy = scope;
  try {
    const response = await relay(operation(state.version, "projects"));
    if (scope !== state.scope) return;
    state.projects = collectionPage(response).items.filter((project) => project && typeof project.id === "string");
    const select = $("project-select");
    select.replaceChildren(new Option("Select a project", ""));
    for (const project of state.projects) select.add(new Option(projectName(project), project.id));
    select.disabled = !state.projects.length;
    if (state.project) {
      const current = state.projects.find((project) => project.id === state.project.id);
      if (!current) { await selectProject(""); return; }
      state.project = current;
      select.value = current.id;
      $("project-path").textContent = projectDirectory(current);
      $("project-path").title = projectDirectory(current);
    }
  } finally { if (state.projectsBusy === scope) state.projectsBusy = null; }
}

async function selectProject(id) {
  const scope = nextScope();
  state.project = state.projects.find((project) => project.id === id) || null;
  state.sessions = [];
  state.sessionCursor = null;
  state.sessionPages = 1;
  resetConversation();
  $("project-select").value = state.project?.id || "";
  $("project-path").textContent = state.project ? projectDirectory(state.project) : "";
  $("project-path").title = $("project-path").textContent;
  $("session-search").disabled = !state.project;
  $("session-search").value = "";
  $("new-chat-button").disabled = !state.project || !state.device?.online;
  renderSessions();
  if (!state.project) { empty("Choose a project.", "Select a project to browse its existing conversations."); return; }
  empty("Loading conversations…", "Reading the conversations in " + projectName(state.project) + ".");
  await loadSessions();
  if (scope !== state.scope) return;
  empty(state.sessions.length ? "Choose a conversation." : "Start a conversation.", state.sessions.length ? "Open an existing conversation from the sidebar, or start a new one in this project." : "This project has no conversations yet. Use the + button next to Conversations to create one.");
}

function renderSessions() {
  const target = $("session-list");
  target.replaceChildren();
  const filter = $("session-search").value.trim().toLocaleLowerCase();
  const visible = state.sessions.filter((session) => session.title.toLocaleLowerCase().includes(filter));
  $("session-count").textContent = String(state.sessions.length) + (state.sessionCursor ? "+" : "");
  $("more-sessions").hidden = !state.sessionCursor;
  if (!visible.length) {
    target.append(node("p", "sidebar-hint", filter ? "No loaded conversations match your search." : state.project ? "No conversations loaded." : "Select a project to browse its conversations."));
    return;
  }
  for (const session of visible) {
    const item = node("button", "session-item" + (state.session?.id === session.id ? " active" : ""));
    item.setAttribute("role", "listitem");
    if (state.session?.id === session.id) item.setAttribute("aria-current", "true");
    item.title = session.title;
    const meta = node("span", "session-meta");
    meta.append(node("span", "", session.archived ? "Archived" : session.parentID ? "Subconversation" : "Conversation"), node("span", "", dateLabel(session.time?.updated || session.time?.created)));
    item.append(node("span", "session-title", session.title), meta);
    item.addEventListener("click", () => selectSession(session).catch((e) => handleError(e, "workspace-notice")));
    target.append(item);
  }
}

async function loadSessions(more = false) {
  if (!state.project || !state.device?.online) return;
  const scope = state.scope;
  if (state.sessionsBusy === scope) return;
  state.sessionsBusy = scope;
  $("more-sessions").disabled = true;
  try {
    const merged = more ? new Map(state.sessions.map((session) => [session.id, session])) : new Map();
    let cursor = more ? state.sessionCursor : null;
    const seen = new Set();
    if (cursor) seen.add(cursor);
    const wantedPages = more ? 1 : state.sessionPages;
    let loadedPages = 0;
    for (let pageIndex = 0; pageIndex < wantedPages; pageIndex += 1) {
      const response = await relay(operation(state.version, "sessions", {
        projectID: state.project.id, directory: projectDirectory(state.project), cursor,
      }));
      if (scope !== state.scope) return;
      const page = collectionPage(response);
      for (const value of page.items) {
        const session = sessionInfo(value);
        merged.set(session.id, session);
      }
      loadedPages += 1;
      cursor = page.next;
      if (!cursor || state.version === 1) break;
      if (seen.has(cursor)) throw new Error("OpenCode returned a repeated pagination cursor.");
      seen.add(cursor);
    }
    state.sessions = [...merged.values()];
    state.sessionCursor = cursor;
    state.sessionPages = more ? state.sessionPages + loadedPages : loadedPages;
    if (state.session) {
      const updated = state.sessions.find((session) => session.id === state.session.id);
      if (updated) { state.session = updated; $("conversation-title").textContent = updated.title; }
    }
    renderSessions();
  } finally {
    if (state.sessionsBusy === scope) state.sessionsBusy = null;
    $("more-sessions").disabled = false;
  }
}

async function selectSession(session) {
  nextScope();
  resetConversation();
  state.session = session;
  $("workspace-empty").hidden = true;
  $("message-list").hidden = false;
  $("composer-form").hidden = false;
  $("conversation-title").textContent = session.title;
  $("conversation-context").textContent = projectName(state.project) + " / " + state.device.name;
  $("prompt-input").value = state.drafts.get(draftKey()) || "";
  $("refresh-chat-button").disabled = false;
  $("sync-status").textContent = "Loading messages…";
  $("workspace-sidebar").classList.remove("open");
  $("sidebar-toggle").setAttribute("aria-expanded", "false");
  updateComposer();
  renderSessions();
  await loadMessages();
}

function appendText(parent, text) {
  if (typeof text !== "string") return;
  const fence = String.fromCharCode(96).repeat(3);
  const sections = text.split(fence);
  for (let index = 0; index < sections.length; index += 1) {
    const part = sections[index];
    if (!part) continue;
    if (index % 2) {
      const newline = part.indexOf("\n");
      const content = newline >= 0 ? part.slice(newline + 1) : part;
      const pre = node("pre");
      pre.append(node("code", "", content.replace(/\n$/, "")));
      parent.append(pre);
    } else parent.append(node("div", "message-text", part));
  }
}

function jsonText(value) {
  if (typeof value === "string") return value;
  return value == null ? "" : JSON.stringify(value, null, 2);
}

function detailsBlock(title, value) {
  const details = node("details", "tool-block");
  details.append(node("summary", "", title));
  const pre = node("pre");
  pre.append(node("code", "", jsonText(value)));
  details.append(pre);
  return details;
}

function renderMessage(record) {
  const item = node("article", "message" + (record.role === "user" ? " user" : ""));
  item.dataset.messageId = record.id;
  const avatar = node("span", "message-avatar", record.role === "user" ? "YOU" : record.role === "assistant" ? "OC" : "·");
  avatar.setAttribute("aria-hidden", "true");
  const content = node("div");
  const meta = node("div", "message-meta");
  meta.append(node("span", "message-role", record.role === "assistant" ? "OpenCode" : record.role === "user" ? "You" : record.role.replaceAll("-", " ")));
  if (record.time) meta.append(node("time", "message-time", new Date(record.time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })));
  const body = node("div", "message-body");
  for (const part of record.parts) {
    if (part.type === "text") appendText(body, part.text);
    else if (part.type === "reasoning") body.append(detailsBlock("Reasoning", part.text));
    else if (part.type === "tool") {
      const toolState = part.state || {};
      const detail = node("details", "tool-block");
      detail.append(node("summary", "", (part.tool || part.name || "Tool") + " · " + (toolState.status || "pending")));
      for (const [label, value] of [["Input", toolState.input], ["Output", toolState.output ?? toolState.content ?? toolState.error]]) {
        if (value == null) continue;
        const pre = node("pre");
        pre.append(node("code", "", jsonText(value)));
        detail.append(node("p", "tool-label", label), pre);
      }
      body.append(detail);
    } else if (part.type === "file") {
      body.append(node("div", "attachment", "Attachment · " + (part.filename || part.name || part.mime || "File")));
    } else {
      body.append(detailsBlock(part.type || "Message data", part));
    }
  }
  if (!record.parts.length) {
    if (record.role === "assistant") body.append(node("p", "message-note", "No text has been recorded for this response yet."));
    body.append(detailsBlock("Conversation event", record.source));
  }
  content.append(meta, body);
  item.append(avatar, content);
  return item;
}

function renderMessages(older = false) {
  // V2 pages were requested newest first. Reverse the preserved server order,
  // rather than inventing an order for messages that share a timestamp.
  const records = state.version === 2
    ? [...state.messages.values()].reverse()
    : [...state.messages.values()].sort((a, b) => a.time - b.time);
  const serialized = JSON.stringify(records);
  $("older-messages").hidden = !state.messageCursor;
  if (serialized === state.lastRender) return;
  state.lastRender = serialized;
  const scroll = $("conversation-scroll");
  const beforeHeight = scroll.scrollHeight;
  const beforeTop = scroll.scrollTop;
  const nearBottom = beforeHeight - beforeTop - scroll.clientHeight < 120;
  const target = $("message-list");
  const fragment = document.createDocumentFragment();
  if (!records.length) {
    fragment.append(node("p", "sidebar-hint", "This conversation is empty. Send a message to begin."));
  } else for (const record of records) fragment.append(renderMessage(record));
  target.replaceChildren(fragment);
  if (older) scroll.scrollTop = beforeTop + (scroll.scrollHeight - beforeHeight);
  else if (nearBottom || beforeHeight <= scroll.clientHeight + 20) scroll.scrollTop = scroll.scrollHeight;
  else scroll.scrollTop = beforeTop;
}

async function loadMessages(older = false) {
  if (!state.session || !state.device?.online || state.view !== "workspace" || document.hidden) return;
  const scope = state.scope;
  if (state.messagesBusy === scope) return;
  state.messagesBusy = scope;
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
    $("sync-status").textContent = "Updated " + new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } finally {
    if (state.messagesBusy === scope) state.messagesBusy = null;
    $("older-messages").disabled = false;
  }
}

async function refreshConversation() {
  if (!state.session) return;
  const session = state.session;
  // A resync deliberately starts from the authoritative history again.
  await selectSession(session);
}

function updateComposer() {
  const enabled = Boolean(state.session && state.device?.online && !state.device.revoked && state.version);
  $("prompt-input").disabled = !enabled;
  $("send-button").disabled = !enabled || state.promptBusy || !$("prompt-input").value.trim();
  $("abort-button").disabled = !enabled;
  $("new-chat-button").disabled = !state.project || !state.device?.online || state.creating;
  $("composer-hint").textContent = state.promptBusy ? "Waiting for OpenCode to accept the message…" : enabled ? "Ctrl / ⌘ + Enter to send" : "Connect this computer to send a message.";
}

async function createConversation() {
  if (!state.project || state.creating) return;
  const scope = state.scope;
  const deviceID = state.device.id;
  const command = operation(state.version, "create", { directory: projectDirectory(state.project) });
  state.creating = true;
  updateComposer();
  try {
    const response = await relay(command, { deviceID, signal: null });
    if (scope !== state.scope) return;
    const session = sessionInfo(response);
    state.sessions = [session, ...state.sessions.filter((current) => current.id !== session.id)];
    await selectSession(session);
    $("prompt-input").focus();
  } catch (error) { handleError(error, "workspace-notice"); }
  finally { state.creating = false; updateComposer(); }
}

function randomMessageID() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return "msg_bridge_" + Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
}

async function sendMessage(event) {
  event.preventDefault();
  const text = $("prompt-input").value;
  if (!text.trim() || !state.session || state.promptBusy || !state.device?.online) return;
  const scope = state.scope;
  const deviceID = state.device.id;
  const key = draftKey();
  const messageID = state.retryCandidate?.key === key && state.retryCandidate.text === text ? state.retryCandidate.id : randomMessageID();
  const command = operation(state.version, "prompt", {
    sessionID: state.session.id, directory: state.session.directory || projectDirectory(state.project),
    text, messageID,
  });
  state.promptBusy = true;
  state.retryCandidate = { key, text, id: messageID };
  updateComposer();
  notice("workspace-notice");
  try {
    await relay(command, { deviceID, signal: null });
    state.drafts.delete(key);
    if (scope !== state.scope) return;
    if ($("prompt-input").value === text) $("prompt-input").value = "";
    state.retryCandidate = null;
    notice("workspace-notice", "OpenCode accepted your message. The conversation updates automatically.");
    await loadMessages();
  } catch (error) {
    if (scope !== state.scope) return;
    if (!error.status || [502, 503, 504].includes(error.status)) {
      notice("workspace-notice", "Delivery could not be confirmed. Refresh the conversation and check whether your message arrived before sending it again. Your draft has been kept.", "warning");
    } else handleError(error, "workspace-notice");
  } finally { state.promptBusy = false; updateComposer(); }
}

async function abortConversation() {
  if (!state.session || !state.device?.online) return;
  const scope = state.scope;
  $("abort-button").disabled = true;
  try {
    await relay(operation(state.version, "abort", {
      sessionID: state.session.id, directory: state.session.directory || projectDirectory(state.project),
    }), { deviceID: state.device.id, signal: null });
    if (scope !== state.scope) return;
    notice("workspace-notice", "The stop request was accepted by OpenCode.");
    await loadMessages();
  } catch (error) {
    if (scope === state.scope) handleError(error, "workspace-notice");
  } finally { updateComposer(); }
}

function confirmAction(title, description, acceptLabel) {
  return new Promise((resolve) => {
    const dialog = $("confirm-dialog");
    $("confirm-title").textContent = title;
    $("confirm-description").textContent = description;
    $("confirm-accept").textContent = acceptLabel;
    const accept = () => { cleanup(); dialog.close(); resolve(true); };
    const cancel = () => { cleanup(); dialog.close(); resolve(false); };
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
    $("pairing-expiry").textContent = "This code has expired. Generate a new code to continue.";
    $("copy-pairing").disabled = true;
    $("pairing-code").value = "";
    clearInterval(state.pairingTimer);
    return;
  }
  $("pairing-expiry").textContent = "Single use · Expires in " + Math.floor(remaining / 60) + "m " + String(remaining % 60).padStart(2, "0") + "s";
}

async function generatePairingCode() {
  if (state.pairingBusy) return;
  state.pairingBusy = true;
  state.pairingExpiry = 0;
  clearInterval(state.pairingTimer);
  $("pairing-code").value = "Generating…";
  $("copy-pairing").disabled = true;
  $("new-pairing-code").disabled = true;
  notice("pairing-notice");
  $("pairing-expiry").textContent = "Preparing a one-time code…";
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
    $("pairing-expiry").textContent = "Could not generate a pairing code.";
    handleError(error, "pairing-notice");
  } finally {
    state.pairingBusy = false;
    $("new-pairing-code").disabled = false;
  }
}

function openPairing() {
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
    info.append(node("p", "user-name", user.username + (user.id === state.me.id ? " · You" : "")));
    info.append(node("p", "user-meta", (user.is_admin ? "Administrator" : "User") + " · " + (user.active ? "Active" : "Disabled")));
    const toggle = node("button", "button " + (user.active ? "ghost" : "secondary"), user.active ? "Disable" : "Enable");
    toggle.disabled = user.id === state.me.id;
    if (toggle.disabled) toggle.title = "You cannot disable the account you are using.";
    toggle.addEventListener("click", async () => {
      if (user.active && !await confirmAction("Disable this account?", user.username + " will lose access to this server and their connected computers.", "Disable account")) return;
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
  // Match Python's Unicode character count. HTML maxlength counts UTF-16
  // units, so the inputs allow space for 1024 supplementary characters.
  if (!current || [...current].length > 1024) {
    passwordNotice("Enter your current password (up to 1024 characters).", true, "current-account-password");
    return;
  }
  if ([...password].length < 12 || [...password].length > 1024) {
    passwordNotice("Your new password must contain 12–1024 characters.", true, "new-account-password");
    return;
  }
  if (password !== confirmation) {
    passwordNotice("The new passwords do not match. Enter the same password twice.", true, "confirm-account-password");
    return;
  }
  if (password === current) {
    passwordNotice("Choose a password different from your current password.", true, "new-account-password");
    return;
  }
  state.passwordBusy = true;
  $("password-form").setAttribute("aria-busy", "true");
  for (const control of $("password-form").querySelectorAll("input, button")) control.disabled = true;
  $("close-password").disabled = true;
  $("password-submit").textContent = "Changing…";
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
      : error.message || "Your password could not be changed. Please try again.";
    passwordNotice(message, true);
  } finally {
    if (!navigating) {
      state.passwordBusy = false;
      $("password-form").removeAttribute("aria-busy");
      for (const control of $("password-form").querySelectorAll("input, button")) control.disabled = false;
      $("close-password").disabled = false;
      $("password-submit").textContent = "Change password";
      if (resumeEvents && state.device && !state.device.revoked) startEvents(state.device.id);
    }
  }
}

function bindEvents() {
  for (const button of document.querySelectorAll("[data-view]")) button.addEventListener("click", () => showView(button.dataset.view));
  for (const id of ["add-computer-sidebar", "add-computer-button", "empty-add-button"]) $(id).addEventListener("click", openPairing);
  $("device-select").addEventListener("change", (event) => selectDevice(event.target.value).catch((e) => handleError(e, "workspace-notice")));
  $("project-select").addEventListener("change", (event) => selectProject(event.target.value).catch((e) => handleError(e, "workspace-notice")));
  $("session-search").addEventListener("input", renderSessions);
  $("more-sessions").addEventListener("click", () => loadSessions(true).catch((e) => handleError(e, "workspace-notice")));
  $("older-messages").addEventListener("click", () => loadMessages(true).catch((e) => handleError(e, "workspace-notice")));
  $("new-chat-button").addEventListener("click", createConversation);
  $("refresh-chat-button").addEventListener("click", () => refreshConversation().catch((e) => handleError(e, "workspace-notice")));
  $("composer-form").addEventListener("submit", sendMessage);
  $("prompt-input").addEventListener("input", () => { saveDraft(); updateComposer(); });
  $("prompt-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); $("composer-form").requestSubmit(); }
  });
  $("abort-button").addEventListener("click", abortConversation);
  $("sidebar-toggle").addEventListener("click", () => {
    const open = $("workspace-sidebar").classList.toggle("open");
    $("sidebar-toggle").setAttribute("aria-expanded", String(open));
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { $("workspace-sidebar").classList.remove("open"); $("sidebar-toggle").setAttribute("aria-expanded", "false"); }
  });
  $("close-pairing").addEventListener("click", () => $("pairing-dialog").close());
  $("pairing-dialog").addEventListener("close", () => {
    clearInterval(state.pairingTimer);
    state.pairingExpiry = 0;
    $("pairing-code").value = "";
    refreshDevices().catch(handleError);
  });
  $("new-pairing-code").addEventListener("click", generatePairingCode);
  $("copy-pairing").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("pairing-code").value);
      $("copy-pairing").textContent = "Copied";
      setTimeout(() => { $("copy-pairing").textContent = "Copy"; }, 1800);
    } catch {
      $("pairing-code").focus();
      $("pairing-code").select();
      notice("pairing-notice", "Select and copy the code from the field above.");
    }
  });
  $("create-user-form").addEventListener("submit", createUser);
  $("account-button").addEventListener("click", openPasswordDialog);
  $("password-form").addEventListener("submit", changePassword);
  for (const id of ["password-cancel", "close-password"]) $(id).addEventListener("click", () => {
    if (!state.passwordBusy) $("password-dialog").close();
  });
  $("password-dialog").addEventListener("cancel", (event) => { if (state.passwordBusy) event.preventDefault(); });
  $("password-dialog").addEventListener("close", () => { clearPasswordForm(); $("account-button").focus(); });
  for (const input of $("password-form").querySelectorAll('input[type="password"]')) {
    input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
  }
  $("logout-button").addEventListener("click", async () => {
    $("logout-button").disabled = true;
    try {
      const response = await fetch("/logout", { method: "POST", headers: { "X-CSRF-Token": state.csrf }, credentials: "same-origin", redirect: "follow" });
      if (!response.ok) throw new Error("Sign out failed. Please try again.");
      state.source?.close();
      window.location.assign("/login");
    } catch (error) { $("logout-button").disabled = false; handleError(error); }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !state.passwordBusy) {
      refreshDevices().catch(handleError);
      if (state.session) refreshConversation().catch((e) => handleError(e, "workspace-notice"));
    }
  });
  window.addEventListener("beforeunload", () => state.source?.close());
  window.addEventListener("pagehide", clearPasswordForm);
}

async function start() {
  bindEvents();
  try {
    state.me = await api("/api/me");
    state.csrf = state.me.csrf_token;
    $("account-name").textContent = state.me.username;
    $("admin-nav").hidden = !state.me.is_admin;
    $("account-button").disabled = false;
    await refreshDevices();
  } catch (error) { handleError(error); }
  setInterval(() => { if (!document.hidden && !state.passwordBusy) refreshDevices().catch(handleError); }, 10000);
  // Authoritative refresh also works while a connector has no event subscription.
  // Mutating requests are never automatically retried.
  setInterval(() => {
    if (!document.hidden && !state.passwordBusy && state.view === "workspace" && state.session) loadMessages().catch((e) => handleError(e, "workspace-notice"));
  }, 3000);
  setInterval(() => {
    if (!document.hidden && !state.passwordBusy && state.view === "workspace" && state.project) loadSessions().catch((e) => handleError(e, "workspace-notice"));
  }, 15000);
  setInterval(() => {
    if (!document.hidden && !state.passwordBusy && state.view === "workspace") refreshProjects().catch((e) => handleError(e, "workspace-notice"));
  }, 30000);
}

start();
