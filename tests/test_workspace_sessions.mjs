import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as opencode from "../server/minicodebridge/static/opencode.mjs";
import * as i18n from "../server/minicodebridge/static/i18n.mjs";
import * as activity from "../server/minicodebridge/static/session-activity.mjs";
import { renderMonitoringSummary } from "../server/minicodebridge/static/monitoring-view.mjs";
import { DeviceRequestQueue } from "../server/minicodebridge/static/request-queue.mjs";

const source = await readFile(new URL("../server/minicodebridge/static/app.js", import.meta.url), "utf8");
const template = await readFile(new URL("../server/minicodebridge/templates/index.html", import.meta.url), "utf8");

function workspace(t, version = 2) {
  const dom = new JSDOM(template, { url: "https://bridge.example.test/", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const imports = { ...opencode, ...i18n, ...activity, DeviceRequestQueue, renderMonitoringSummary, document: dom.window.document, window: dom.window, Option: dom.window.Option };
  // Exercise the production controller and DOM; replace only its startup and
  // transport boundary so the test cannot contact a server or create timers.
  const program = source.replace(/^import .*;\n/gm, "").replace(/\nstart\(\);\s*$/, `
    return { state, loadSessions, loadSessionDetails, selectSession, selectProject,
      renderSessions, bindEvents, createConversation, loadMessages,
      setRelay(value) { relay = (command, options) => {
        // Optional activity reads are covered independently. Keep these tests
        // focused on the list/history requests and their source pagination.
        if (command.path === "/api/session/active") return Promise.resolve({ data: {} });
        if (command.path.startsWith("/session/status?")) return Promise.resolve({});
        return value(command, options);
      }; } };
  `);
  const app = new Function(...Object.keys(imports), program)(...Object.values(imports));
  const project = { id: "project_fixture", name: "Fixture project", directory: "/fixture" };
  app.state.device = { id: "device_fixture", name: "Fixture computer", online: true, version: "0.1.3" };
  app.state.projects = [project];
  app.state.project = project;
  app.state.version = version;
  const requests = [];
  app.setRelay(async command => { requests.push(command); throw new Error("Unexpected relay request"); });
  return { app, document: dom.window.document, dom, requests };
}

const root = (id = "ses_root", title = "Main conversation") => ({ id, title, directory: "/fixture" });
const child = (id = "ses_child", parentID = "ses_root") => ({ id, title: "Agent subtask", parentID, directory: "/fixture" });
const titles = document => [...document.querySelectorAll("#session-list .session-title")].map(node => node.textContent);

for (const version of [1, 2]) test(`V${version} mixed lists, search, language refresh and later snapshots show only original main IDs`, async t => {
  const { app, document, dom } = workspace(t, version);
  let items = [child(), root(), child("ses_grandchild", "ses_child"), { ...root("ses_fork", "Main conversation"), fork: { sessionID: "ses_root" } }];
  const snapshot = structuredClone(items);
  app.setRelay(async command => {
    assert.equal(command.method, "GET");
    return version === 1 ? items : { data: items };
  });
  await app.loadSessions();
  assert.deepEqual(app.state.sessions.map(item => item.id), ["ses_root", "ses_fork"]);
  assert.equal(document.getElementById("session-count").textContent, "2");
  assert.deepEqual(titles(document), ["Main conversation", "Main conversation"]);
  document.getElementById("session-search").value = "Agent";
  app.renderSessions();
  assert.deepEqual(titles(document), []);
  assert.equal(document.getElementById("session-count").textContent, "2");
  assert.deepEqual(items, snapshot, "filtering must not mutate OpenCode records");

  document.getElementById("session-search").value = "";
  items = [child("ses_new"), { ...root(), title: "Renamed main conversation" }, child(), { ...root("ses_fork", "Main conversation"), fork: { sessionID: "ses_root" } }];
  await app.loadSessions();
  assert.deepEqual(app.state.sessions.map(item => item.id), ["ses_root", "ses_fork"]);
  assert.deepEqual(titles(document), ["Renamed main conversation", "Main conversation"]);
  app.bindEvents();
  document.dispatchEvent(new dom.window.CustomEvent("mcb:languagechange"));
  assert.equal(document.getElementById("session-count").textContent, "2");
});

test("child-only V2 pages are skipped with their opaque cursor and replayed on refresh", async t => {
  const { app, document } = workspace(t);
  const requested = [];
  app.setRelay(async command => {
    const cursor = new URL("https://fixture" + command.path).searchParams.get("cursor");
    requested.push(cursor);
    if (!cursor) return { data: [child()], cursor: { next: "children +/=" } };
    if (cursor === "children +/=") return { data: [child("ses_nested", "ses_child")], cursor: { next: "parents +/=" } };
    assert.equal(cursor, "parents +/=");
    return { data: [root()], cursor: { next: null } };
  });
  await app.loadSessions();
  assert.deepEqual(requested, [null, "children +/=", "parents +/="]);
  assert.deepEqual(titles(document), ["Main conversation"]);
  assert.equal(app.state.sessionPages, 3);
  assert.equal(document.getElementById("session-count").textContent, "1");
  requested.length = 0;
  await app.loadSessions();
  assert.deepEqual(requested, [null, "children +/=", "parents +/="]);
});

test("Load more skips child-only pages even when main conversations are already present", async t => {
  const { app, document } = workspace(t);
  app.state.sessions = [root()];
  app.state.sessionCursor = "children";
  let calls = 0;
  app.setRelay(async command => {
    calls += 1;
    const cursor = new URL("https://fixture" + command.path).searchParams.get("cursor");
    if (cursor === "children") return { data: [child()], cursor: { next: "older" } };
    assert.equal(cursor, "older");
    return { data: [root("ses_older", "Older conversation")] };
  });
  await app.loadSessions(true);
  assert.equal(calls, 2);
  assert.deepEqual(titles(document), ["Main conversation", "Older conversation"]);
  assert.equal(app.state.sessionPages, 3);
});

test("all-child pagination is bounded and keeps Load more without claiming the project is empty", async t => {
  const { app, document } = workspace(t);
  let calls = 0;
  app.setRelay(async () => ({ data: [child("ses_child_" + ++calls)], cursor: { next: "page_" + calls } }));
  await app.selectProject("project_fixture");
  assert.equal(calls, 11);
  assert.equal(app.state.sessionCursor, "page_11");
  assert.equal(document.getElementById("session-count").textContent, "0+");
  assert.equal(document.getElementById("more-sessions").hidden, false);
  assert.match(document.getElementById("empty-description").textContent, /Load more conversations/);
  calls = 0;
  await app.loadSessions();
  assert.equal(calls, 11, "background refresh must not grow the automatic scan budget");
});

test("repeated child-page cursors fail without replacing the existing main-session snapshot", async t => {
  const { app } = workspace(t);
  app.state.sessions = [root()];
  app.setRelay(async () => ({ data: [child()], cursor: { next: "repeated" } }));
  await assert.rejects(app.loadSessions(), /repeated pagination cursor/);
  assert.deepEqual(app.state.sessions.map(item => item.id), ["ses_root"]);
});

for (const via of ["list", "detail"]) test(`authoritative ${via} child metadata clears selection, retains its draft and disables mutations`, async t => {
  const { app, document } = workspace(t);
  const old = root("ses_child", "Previously unclassified conversation");
  app.state.sessions = [old, root()];
  app.state.session = old;
  app.state.messages.set("msg_old", { id: "msg_old" });
  document.getElementById("prompt-input").value = "Unsent child draft";
  const oldSignal = app.state.readAbort.signal;
  const before = app.state.scope;
  app.setRelay(async command => {
    assert.equal(command.method, "GET");
    return via === "list" ? { data: [child(), root()] } : { data: child() };
  });
  if (via === "list") await app.loadSessions();
  else assert.equal(await app.loadSessionDetails(), false);
  assert.equal(app.state.session, null);
  assert.equal(app.state.scope, before + 1);
  assert.equal(oldSignal.aborted, true);
  assert.equal(app.state.messages.size, 0);
  assert.equal(app.state.drafts.get("device_fixture:ses_child"), "Unsent child draft");
  assert.equal(app.state.drafts.has("device_fixture:ses_root"), false);
  assert.equal(document.getElementById("composer-form").hidden, true);
  assert.equal(document.getElementById("send-button").disabled, true);
  assert.equal(document.getElementById("more-sessions").disabled, false);
  assert.deepEqual(titles(document), ["Main conversation"]);
});

test("old list snapshots cannot restore a hidden child after authoritative detail changes scope", async t => {
  const { app, document } = workspace(t);
  const old = root("ses_child");
  app.state.sessions = [old];
  app.state.session = old;
  let release;
  app.setRelay(command => command.path === "/api/session/ses_child"
    ? Promise.resolve({ data: child() })
    : new Promise(resolve => { release = resolve; }));
  const pending = app.loadSessions();
  await app.loadSessionDetails();
  release({ data: [old] });
  await pending;
  assert.equal(app.state.session, null);
  assert.deepEqual(app.state.sessions, []);
  assert.deepEqual(titles(document), []);
});

test("known children cannot be selected, and an unexpected create response is never opened or replayed", async t => {
  const { app, document } = workspace(t);
  const commands = [];
  app.setRelay(async command => { commands.push(command); return { data: child() }; });
  await app.selectSession(child());
  assert.equal(commands.length, 0);
  await app.createConversation();
  assert.equal(commands.length, 1);
  assert.equal(commands[0].method, "POST");
  assert.equal(commands[0].path, "/api/session");
  assert.equal(app.state.session, null);
  assert.deepEqual(app.state.sessions, []);
  assert.match(document.getElementById("workspace-notice").textContent, /subconversation/);
});
