import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as opencode from "../server/minicodebridge/static/opencode.mjs";
import * as i18n from "../server/minicodebridge/static/i18n.mjs";
import * as badges from "../server/minicodebridge/static/session-activity.mjs";
import { renderMonitoringSummary } from "../server/minicodebridge/static/monitoring-view.mjs";
import { DeviceRequestQueue } from "../server/minicodebridge/static/request-queue.mjs";

const source = await readFile(new URL("../server/minicodebridge/static/app.js", import.meta.url), "utf8");
const template = await readFile(new URL("../server/minicodebridge/templates/index.html", import.meta.url), "utf8");
const turn = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
};
const root = (id = "ses_a", directory = "/fixture") => ({ id, title: "Conversation " + id, directory });

function workspace(t, version = 2) {
  const dom = new JSDOM(template, { url: "https://bridge.example.test/", pretendToBeVisual: true });
  const document = dom.window.document;
  let now = 1000000;
  let timerID = 0;
  const timers = new Map();
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  class Events {
    constructor() { this.listeners = new Map(); }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    emit(type, payload = {}) { this.listeners.get(type)?.({ data: JSON.stringify(payload) }); }
    close() { this.closed = true; }
  }
  const imports = { ...opencode, ...i18n, ...badges, DeviceRequestQueue, renderMonitoringSummary, document,
    window: dom.window, Option: dom.window.Option, Date: Clock, EventSource: Events,
    setTimeout(fn, delay) { const id = ++timerID; timers.set(id, { fn, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const program = source.replace(/^import .*;\n/gm, "").replace(/\nstart\(\);\s*$/, `
    return { state, renderSessions, refreshSessionActivity, updateSessionActivities,
      resetSessionActivity, sessionActivityScope, sessionActivity, nextScope,
      selectSession, sendMessage, abortConversation, startEvents, bindEvents,
      setRelay(value) { relay = value; }, setAPI(value) { api = value; },
      quietReaders() { loadMessages = async () => {}; loadModels = async () => {};
        loadSessionDetails = async () => true; loadSessions = async () => {};
        refreshDevices = async () => {}; } };
  `);
  const app = new Function(...Object.keys(imports), program)(...Object.values(imports));
  const project = { id: "project_fixture", name: "Fixture project", directory: "/fixture" };
  app.state.device = { id: "device_fixture", name: "Fixture computer", online: true, version: "0.1.3" };
  app.state.projects = [project];
  app.state.project = project;
  app.state.version = version;
  app.state.sessions = [root(), root("ses_b")];
  app.renderSessions();
  t.after(() => {
    app.state.activity?.abort.abort();
    app.state.readAbort.abort();
    app.state.source?.close();
    timers.clear();
    dom.window.close();
  });
  const advance = ms => {
    now += ms;
    for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.fn(); }
  };
  const activity = id => document.querySelector(`[data-session-id="${id}"] .session-activity`)?.dataset.activity;
  return { app, document, dom, advance, activity };
}

test("one V2 global read updates unopened main chats in place and preserves keyboard focus", async t => {
  const { app, document, activity } = workspace(t);
  app.state.sessions.push({ ...root("ses_child"), parentID: "ses_a" });
  app.renderSessions();
  const button = document.querySelector('[data-session-id="ses_b"]');
  const badge = button.querySelector(".session-activity");
  button.focus();
  let calls = 0;
  app.setRelay(async command => {
    calls += 1;
    assert.deepEqual(command, { method: "GET", path: "/api/session/active", body: null });
    return { data: { ses_a: { type: "running" }, ses_child: { type: "running" } } };
  });
  await app.refreshSessionActivity();
  assert.equal(calls, 1);
  assert.equal(app.state.session, null, "unopened conversations still receive activity");
  assert.equal(activity("ses_a"), "busy");
  assert.equal(activity("ses_b"), "idle");
  assert.equal(activity("ses_child"), undefined);
  assert.equal(document.activeElement, button);
  assert.equal(document.querySelector('[data-session-id="ses_b"]'), button);
  assert.equal(button.querySelector(".session-activity"), badge);
  await app.refreshSessionActivity();
  assert.equal(calls, 1, "ordinary refreshes respect the poll interval");
});

test("V1 reads distinct worktree directories without treating another directory's omissions as idle", async t => {
  const { app, activity } = workspace(t, 1);
  app.state.sessions = [root("ses_a", "/worktree-a"), root("ses_b", "/worktree-b"), root("ses_c", "/worktree-a")];
  app.renderSessions();
  const requested = [];
  app.setRelay(async command => {
    const directory = new URL(command.path, "http://local").searchParams.get("directory");
    requested.push(directory);
    return directory === "/worktree-a" ? { ses_a: { type: "busy" } } : { ses_b: { type: "retry", attempt: 1 } };
  });
  await app.refreshSessionActivity();
  assert.deepEqual(requested, ["/worktree-a", "/worktree-b"]);
  assert.equal(activity("ses_a"), "busy");
  assert.equal(activity("ses_b"), "retry");
  assert.equal(activity("ses_c"), "idle");
  app.state.sessions[0] = root("ses_a", "/worktree-b");
  app.renderSessions();
  assert.equal(activity("ses_a"), "unknown", "moving into a different cached directory needs a new sample");
});

test("V1 polling has a fair four-directory budget and independent expiry", async t => {
  const { app, advance, activity } = workspace(t, 1);
  app.state.sessions = Array.from({ length: 7 }, (_, index) => root("ses_" + index, "/tree-" + index));
  app.renderSessions();
  const requested = [];
  app.setRelay(async command => {
    const directory = new URL(command.path, "http://local").searchParams.get("directory");
    requested.push(directory);
    return { ["ses_" + directory.at(-1)]: { type: "busy" } };
  });
  await app.refreshSessionActivity();
  assert.deepEqual(requested, ["/tree-0", "/tree-1", "/tree-2", "/tree-3"]);
  assert.equal(activity("ses_4"), "unknown");
  advance(4000);
  await app.refreshSessionActivity();
  assert.deepEqual(requested.slice(4), ["/tree-4", "/tree-5", "/tree-6", "/tree-0"]);
  advance(16000);
  app.updateSessionActivities();
  assert.equal(activity("ses_1"), "unknown");
  assert.equal(activity("ses_4"), "busy");
  advance(4000);
  app.updateSessionActivities();
  assert.equal(activity("ses_4"), "unknown");
});

test("errors and malformed snapshots clear busy without notices; unsupported status routes back off", async t => {
  const { app, document, advance, activity } = workspace(t);
  let response = { data: { ses_a: { type: "running" } } };
  let calls = 0;
  app.setRelay(async () => { calls += 1; if (response instanceof Error) throw response; return response; });
  await app.refreshSessionActivity();
  assert.equal(activity("ses_a"), "busy");
  response = {};
  await app.refreshSessionActivity(true);
  assert.equal(activity("ses_a"), "unknown");
  assert.equal(activity("ses_b"), "unknown", "invalid omission does not mean idle");
  response = Object.assign(new Error("Optional endpoint unavailable"), { status: 404 });
  await app.refreshSessionActivity(true);
  const previous = calls;
  await app.refreshSessionActivity(true);
  advance(4000);
  await app.refreshSessionActivity();
  assert.equal(calls, previous, "even forced refreshes honor the unsupported-route cooldown");
  assert.equal(document.getElementById("global-notice").textContent, "");
  assert.equal(document.getElementById("workspace-notice").textContent, "");
  advance(56000);
  response = { data: {} };
  await app.refreshSessionActivity();
  assert.equal(calls, previous + 1);
  assert.equal(activity("ses_a"), "idle");
});

test("pending reads coalesce and cannot keep a busy badge alive beyond its freshness window", async t => {
  const { app, advance, activity } = workspace(t);
  app.setRelay(async () => ({ data: { ses_a: { type: "running" } } }));
  await app.refreshSessionActivity();
  advance(4000);
  const pending = deferred();
  let calls = 0;
  app.setRelay(() => { calls += 1; return pending.promise; });
  const first = app.refreshSessionActivity();
  const second = app.refreshSessionActivity();
  const third = app.refreshSessionActivity();
  assert.equal(calls, 1);
  advance(16000);
  app.updateSessionActivities();
  assert.equal(activity("ses_a"), "unknown");
  advance(4000);
  pending.resolve({ data: { ses_a: { type: "running" } } });
  await Promise.all([first, second, third]);
  assert.equal(activity("ses_a"), "unknown", "a response sampled before its timeout cannot restart the spinner");
});

test("changing the selected conversation preserves activity and does not cancel the shared poll", async t => {
  const { app, activity } = workspace(t);
  app.quietReaders();
  const pending = deferred();
  let signal;
  app.setRelay((_command, options) => { signal = options.signal; return pending.promise; });
  const read = app.refreshSessionActivity();
  await app.selectSession(app.state.sessions[1]);
  assert.equal(signal.aborted, false, "chat read cancellation must not cancel the project status read");
  pending.resolve({ data: { ses_a: { type: "running" } } });
  await read;
  assert.equal(activity("ses_a"), "busy");
  assert.equal(activity("ses_b"), "idle");
  await app.selectSession(app.state.sessions[0]);
  assert.equal(activity("ses_a"), "busy");
});

for (const change of ["device", "project", "directory", "version", "same-id reconnect"]) {
  test(`a delayed activity response is discarded after changing ${change}`, async t => {
    const { app, activity } = workspace(t);
    const pending = deferred();
    let signal;
    app.setRelay((_command, options) => { signal = options.signal; return pending.promise; });
    const read = app.refreshSessionActivity();
    if (change === "device") app.state.device = { ...app.state.device, id: "device_other" };
    if (change === "project") app.state.project = { ...app.state.project, id: "project_other" };
    if (change === "directory") app.state.project = { ...app.state.project, directory: "/other" };
    if (change === "version") app.state.version = 1;
    if (change === "same-id reconnect") app.resetSessionActivity();
    app.updateSessionActivities();
    assert.equal(signal.aborted, true);
    pending.resolve({ data: { ses_a: { type: "running" } } });
    await read;
    assert.equal(activity("ses_a"), "unknown");
  });
}

test("offline, revoked, hidden and non-workspace states do not poll or retain false busy", async t => {
  const { app, document, advance, activity } = workspace(t);
  let calls = 0;
  app.setRelay(async () => { calls += 1; return { data: { ses_a: { type: "running" } } }; });
  await app.refreshSessionActivity();
  app.state.device.online = false;
  await app.refreshSessionActivity(true);
  assert.equal(activity("ses_a"), "unknown");
  app.state.device.online = true;
  app.state.device.revoked = true;
  await app.refreshSessionActivity(true);
  assert.equal(calls, 1);
  app.state.device.revoked = false;
  await app.refreshSessionActivity(true);
  assert.equal(activity("ses_a"), "busy");
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  advance(20000);
  await app.refreshSessionActivity(true);
  assert.equal(activity("ses_a"), "unknown");
  assert.equal(calls, 2);
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  app.state.view = "devices";
  await app.refreshSessionActivity(true);
  assert.equal(calls, 2);
});

test("session metadata cannot overwrite status and new rows need their own successful sample", async t => {
  const { app, activity } = workspace(t);
  app.setRelay(async () => ({ data: { ses_a: { type: "running" }, ses_new: { type: "running" } } }));
  await app.refreshSessionActivity();
  app.state.sessions = [{ ...root(), title: "Renamed", status: "idle" }, root("ses_b"), root("ses_new")];
  app.renderSessions();
  assert.equal(activity("ses_a"), "busy");
  assert.equal(activity("ses_new"), "unknown");
  await app.refreshSessionActivity(true);
  assert.equal(activity("ses_new"), "busy");
});

test("prompt and stop acknowledgements trigger authoritative reads without inferring completion or replaying writes", async t => {
  const { app, document, activity } = workspace(t);
  app.quietReaders();
  app.state.session = app.state.sessions[0];
  app.setRelay(async () => ({ data: { ses_a: { type: "running" } } }));
  await app.refreshSessionActivity();
  const status = deferred();
  const requests = [];
  app.setRelay(command => { requests.push(command); return command.method === "GET" ? status.promise : Promise.resolve({}); });
  document.getElementById("prompt-input").value = "Continue";
  await app.sendMessage({ preventDefault() {} });
  assert.equal(requests.filter(command => command.method === "POST").length, 1);
  assert.equal(activity("ses_a"), "unknown", "accepted prompt is not evidence that OpenCode is working or finished");
  status.resolve({ data: { ses_a: { type: "running" } } });
  await turn();
  assert.equal(activity("ses_a"), "busy");
  const afterStop = deferred();
  app.setRelay(command => { requests.push(command); return command.method === "GET" ? afterStop.promise : Promise.resolve({}); });
  await app.abortConversation();
  assert.equal(activity("ses_a"), "unknown", "accepted stop is not proof the process has stopped");
  afterStop.resolve({ data: { ses_a: { type: "running" } } });
  await turn();
  assert.equal(activity("ses_a"), "busy");
  assert.equal(requests.filter(command => command.method === "POST").length, 2);
});

test("status events, resync and stream errors invalidate samples, including a reconnect with the same IDs", async t => {
  const { app, activity } = workspace(t);
  app.quietReaders();
  app.setRelay(async () => ({ data: { ses_a: { type: "running" } } }));
  app.startEvents(app.state.device.id);
  const original = app.state.source;
  await app.refreshSessionActivity();
  assert.equal(activity("ses_a"), "busy");
  original.onerror();
  assert.equal(activity("ses_a"), "unknown");
  original.emit("resync");
  await turn();
  assert.equal(activity("ses_a"), "busy");
  original.emit("status");
  assert.equal(activity("ses_a"), "unknown");
  await turn();
  assert.equal(activity("ses_a"), "busy");
  app.startEvents(app.state.device.id);
  await app.refreshSessionActivity();
  original.onerror();
  original.emit("resync");
  assert.equal(activity("ses_a"), "busy", "late events from a replaced stream must not touch the new generation");
});

test("activity uses the existing per-device queue and an aborted in-flight read keeps its transport slot", async t => {
  const { app, advance, activity } = workspace(t);
  const transport = deferred();
  let calls = 0;
  app.setAPI(async (_path, options) => {
    calls += 1;
    assert.equal(options.data.path, "/api/session/active");
    return transport.promise;
  });
  const first = app.refreshSessionActivity();
  await turn();
  assert.equal(calls, 1);
  app.resetSessionActivity();
  const second = app.refreshSessionActivity();
  await turn();
  assert.equal(calls, 1, "a generation reset must not release an already dispatched relay");
  advance(20000);
  transport.resolve({ status: 200, body: JSON.stringify({ data: { ses_a: { type: "running" } } }) });
  await Promise.all([first, second]);
  assert.equal(calls, 1, "the expired queued read is skipped before dispatch");
  assert.equal(activity("ses_a"), "unknown");
});
