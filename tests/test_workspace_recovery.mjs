import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as opencode from "../server/minicodebridge/static/opencode.mjs";
import * as i18n from "../server/minicodebridge/static/i18n.mjs";
import * as activity from "../server/minicodebridge/static/session-activity.mjs";
import { DeviceRequestQueue } from "../server/minicodebridge/static/request-queue.mjs";

const source = await readFile(new URL("../server/minicodebridge/static/app.js", import.meta.url), "utf8");
const template = await readFile(new URL("../server/minicodebridge/templates/index.html", import.meta.url), "utf8");
const busy = () => Object.assign(new Error("Device has too many pending requests."), { status: 429 });
const turn = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, version = 2) {
  const dom = new JSDOM(template, { url: "https://bridge.example.test/", pretendToBeVisual: true });
  const imports = { ...opencode, ...i18n, ...activity, DeviceRequestQueue,
    document: dom.window.document, window: dom.window, Option: dom.window.Option };
  // Keep the actual readers, error handlers and DOM. Only transport, startup
  // and unrelated optional model/activity sampling are replaced.
  const program = source.replace(/^import .*;\n/gm, "").replace(/\nstart\(\);\s*$/, `
    refreshSessionActivity = async () => {};
    loadModels = async () => {};
    return { state, loadMessages, loadSessions, refreshProjects, loadSessionDetails,
      refreshConversation, nextScope, notice, handleError, bindEvents, sendMessage,
      setRelay(value) { relay = value; } };
  `);
  const app = new Function(...Object.keys(imports), program)(...Object.values(imports));
  app.state.device = { id: "device_original", name: "Fixture computer", online: true };
  app.state.service = version === 3 ? "codex" : "opencode";
  app.state.version = version;
  app.state.project = { id: "project_original", name: "Fixture project", directory: "/fixture" };
  app.state.projects = [app.state.project];
  app.state.session = { id: "ses_original", title: "Original conversation", directory: "/fixture" };
  app.state.sessions = [app.state.session];
  const calls = [];
  const successful = command => {
    if (command.action === "projects" || command.path?.startsWith("/api/project")) return { data: app.state.projects };
    if (command.action === "sessions" || command.path?.startsWith("/api/session?")) return { data: app.state.sessions };
    if (command.action === "session" || command.path === "/api/session/" + app.state.session.id) return { data: { ...app.state.session } };
    return { data: [] };
  };
  let handler = successful;
  app.setRelay(async command => { calls.push(command); return handler(command); });
  const banner = dom.window.document.getElementById("workspace-notice");
  const read = async (name, ...args) => {
    try { await app[name](...args); }
    catch (error) { app.handleError(error, "workspace-notice"); }
  };
  t.after(() => dom.window.close());
  return { app, document: dom.window.document, banner, calls, successful, read, setHandler(value) { handler = value; } };
}

for (const name of ["loadMessages", "loadSessions", "refreshProjects", "loadSessionDetails"]) {
  test(`a successful ${name} refresh removes its temporary relay failure`, async t => {
    const f = fixture(t);
    f.setHandler(() => { throw busy(); });
    await f.read(name);
    assert.equal(f.banner.hidden, false);
    assert.match(f.banner.textContent, /too many pending/);
    f.setHandler(f.successful);
    await f.read(name);
    assert.equal(f.banner.hidden, true, "the restored resource clears its obsolete error");
    assert.equal(f.calls.length, 2, "reads are not automatically replayed by the recovery handler");
  });
}

test("an unrelated successful read cannot clear a failed history refresh", async t => {
  const f = fixture(t);
  f.setHandler(() => { throw busy(); });
  await f.read("loadMessages");
  f.setHandler(f.successful);
  await f.read("loadSessionDetails");
  await f.read("loadSessions");
  await f.read("refreshProjects");
  assert.equal(f.banner.hidden, false);
  await f.read("loadMessages");
  assert.equal(f.banner.hidden, true);
});

test("older-page failures remain until that page is successfully loaded", async t => {
  const f = fixture(t);
  f.app.state.messageCursor = "older-original";
  f.setHandler(() => { throw busy(); });
  await f.read("loadMessages", true);
  f.setHandler(() => ({ data: [], cursor: { next: "older-original" } }));
  await f.read("loadMessages");
  assert.equal(f.banner.hidden, false, "refreshing only the current page did not recover the older page");
  f.setHandler(() => ({ data: [] }));
  await f.read("loadMessages", true);
  assert.equal(f.banner.hidden, true);
});

for (const change of ["computer", "service", "project", "conversation", "session directory"]) {
  test(`a successful read in another ${change} cannot dismiss the previous error`, async t => {
    const f = fixture(t);
    f.setHandler(() => { throw busy(); });
    await f.read("loadMessages");
    if (change === "computer") f.app.state.device = { ...f.app.state.device, id: "device_other" };
    if (change === "service") { f.app.state.service = "codex"; f.app.state.version = 3; }
    if (change === "project") f.app.state.project = { ...f.app.state.project, id: "project_other" };
    if (change === "conversation") f.app.state.session = { ...f.app.state.session, id: "ses_other" };
    if (change === "session directory") f.app.state.session = { ...f.app.state.session, directory: "/other-worktree" };
    f.setHandler(f.successful);
    await f.read("loadMessages");
    assert.equal(f.banner.hidden, false);
  });
}

test("a late failed read after navigation cannot replace the new workspace notice", async t => {
  const f = fixture(t);
  let reject;
  f.setHandler(() => new Promise((resolve, fail) => { reject = fail; }));
  const old = f.read("loadMessages");
  f.app.nextScope();
  f.app.state.session = { ...f.app.state.session, id: "ses_other" };
  f.app.notice("workspace-notice", "New workspace notice");
  reject(busy());
  await old;
  assert.equal(f.banner.textContent, "New workspace notice");
});

test("a newer notice keeps ownership when the previously failed read recovers", async t => {
  const f = fixture(t);
  f.setHandler(() => { throw busy(); });
  await f.read("loadMessages");
  f.app.notice("workspace-notice", "Export completed.");
  f.setHandler(f.successful);
  await f.read("loadMessages");
  assert.equal(f.banner.hidden, false);
  assert.equal(f.banner.textContent, "Export completed.");
});

test("a late failed poll and its recovery cannot replace newer action feedback", async t => {
  const f = fixture(t);
  let reject;
  f.setHandler(() => new Promise((resolve, fail) => { reject = fail; }));
  const old = f.read("loadMessages");
  f.app.notice("workspace-notice", "New action feedback");
  reject(busy());
  await old;
  assert.equal(f.banner.textContent, "New action feedback");
  f.setHandler(f.successful);
  await f.read("loadMessages");
  assert.equal(f.banner.hidden, false);
  assert.equal(f.banner.textContent, "New action feedback");
});

test("ordinary refresh and explicit Refresh retain an uncertain mutation and its draft", async t => {
  const f = fixture(t);
  const input = f.document.getElementById("prompt-input");
  input.value = "Preserve this unsent draft";
  f.setHandler(command => {
    if (command.method === "POST") throw Object.assign(new Error("Delivery unknown"), { status: 504 });
    return f.successful(command);
  });
  await f.app.sendMessage({ preventDefault() {} });
  const warning = f.banner.textContent;
  assert.match(warning, /Delivery could not be confirmed/);
  f.setHandler(() => { throw busy(); });
  await f.read("loadMessages");
  assert.equal(f.banner.textContent, warning, "a failed poll cannot take ownership of the mutation warning");
  f.setHandler(f.successful);
  await f.app.refreshConversation();
  assert.equal(f.banner.textContent, warning);
  f.app.bindEvents();
  f.document.getElementById("refresh-chat-button").disabled = false;
  f.document.getElementById("refresh-chat-button").click();
  await turn();
  assert.equal(f.banner.textContent, warning);
  assert.equal(f.banner.hidden, false);
  assert.equal(input.value, "Preserve this unsent draft");
  assert.equal(f.calls.filter(command => command.method === "POST").length, 1, "no mutation retry");
});

test("an old prompt acknowledgement does not hide a later real refresh failure", async t => {
  const f = fixture(t);
  f.document.getElementById("prompt-input").value = "Fixture prompt";
  await f.app.sendMessage({ preventDefault() {} });
  assert.match(f.banner.textContent, /accepted your message/);
  f.setHandler(() => { throw Object.assign(new Error("Device is offline."), { status: 503 }); });
  await f.read("loadMessages");
  assert.equal(f.banner.hidden, false);
  assert.equal(f.banner.textContent, "Device is offline.");
  f.setHandler(f.successful);
  await f.read("loadMessages");
  assert.equal(f.banner.hidden, true);
});

test("recovery is also scoped to a Codex history read", async t => {
  const f = fixture(t, 3);
  f.setHandler(command => { assert.equal(command.service, "codex"); throw busy(); });
  await f.read("loadMessages");
  assert.equal(f.banner.hidden, false);
  f.setHandler(f.successful);
  await f.read("loadSessionDetails");
  assert.equal(f.banner.hidden, false);
  await f.read("loadMessages");
  assert.equal(f.banner.hidden, true);
});

test("recovery does not silently erase permanent authorization errors", async t => {
  const f = fixture(t);
  f.setHandler(() => { throw Object.assign(new Error("Forbidden operation"), { status: 403 }); });
  await f.read("loadMessages");
  f.setHandler(f.successful);
  await f.read("loadMessages");
  assert.equal(f.banner.hidden, false);
  assert.equal(f.banner.textContent, "Forbidden operation");
});
