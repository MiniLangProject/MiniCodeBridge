import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { automationInfo, automationList, automationOperation, AutomationContractError, supportsAutomations } from "../server/minicodebridge/static/automation-data.mjs";
import { createAutomationsView } from "../server/minicodebridge/static/automations-view.mjs";
import { setLanguage, t } from "../server/minicodebridge/static/i18n.mjs";

const BASE = "/api/experimental/automation";
const NOW = 1796670000000;
const device = (id = "computer_a", other = {}) => ({ id, name: "My computer " + id, online: true, version: "0.1.4", ...other });
const info = (id = "aut_original", other = {}) => ({
  id, name: "Daily build", projectID: "prj_original", directory: "C:\\Work Files\\project",
  sessionID: "ses_owner", trigger: { type: "cron", cron: "0 9 * * 1-5" }, tz: "Europe/Berlin",
  action: { type: "prompt", prompt: "Check the build.\nKeep this exact text.", to: { session: "ses_original" } },
  status: "active", runCount: 12, nextDueAt: NOW + 60000, lastRunAt: NOW - 3600000,
  time: { created: NOW - 86400000, updated: NOW }, ...other,
});
const detailResponse = value => ({ data: value });
const listResponse = (...values) => ({ data: values });
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; };

const template = readFileSync(new URL("../server/minicodebridge/templates/index.html", import.meta.url), "utf8")
  .replace(/\{\{ _\("([^\"]*)"\) \}\}/g, "$1")
  .replace(/\{\{[\s\S]*?\}\}/g, "")
  .replace(/\{%[\s\S]*?%\}/g, "");

function fixture(transport, approve = async () => true) {
  const dom = new JSDOM(template, { url: "https://bridge.test/", pretendToBeVisual: true });
  const document = dom.window.document;
  setLanguage("en", { document, persist: false });
  const calls = [], confirmations = [];
  const view = createAutomationsView({ document,
    relay: (command, options) => { calls.push({ command, options }); return transport(command, options); },
    confirm: (...args) => { confirmations.push(args); return approve(...args); },
  });
  const $ = id => document.getElementById(id);
  const close = () => { view.destroy(); dom.window.close(); };
  const choose = id => { $("automations-device").value = id; $("automations-device").dispatchEvent(new dom.window.Event("change")); };
  const select = id => [...$("automations-list").querySelectorAll("button")].find(button => button.dataset.automationId === id).click();
  return { dom, document, view, calls, confirmations, $, close, choose, select };
}

test("automation endpoint construction exposes only the exact approved routes and scopes", () => {
  assert.deepEqual(automationOperation("list"), { method: "GET", path: BASE, body: null });
  const scoped = automationOperation("list", { directory: "C:\\Work Files", sessionID: "ses_original" });
  const query = new URL("https://local.test" + scoped.path).searchParams;
  assert.equal(query.get("directory"), "C:\\Work Files");
  assert.equal(query.get("sessionID"), "ses_original");
  for (const action of ["detail", "pause", "resume"]) {
    assert.deepEqual(automationOperation(action, { automationID: "aut_original" }), {
      method: action === "detail" ? "GET" : "POST", path: BASE + "/aut_original" + (action === "detail" ? "" : "/" + action), body: null,
    });
  }
  for (const action of ["create", "delete", "run", "update", "PATCH", "unknown"]) assert.throws(() => automationOperation(action, { automationID: "aut_original" }));
  for (const id of ["ses_original", "aut_", "aut_a/pause", "aut_%61", "aut_" + "x".repeat(125)]) assert.throws(() => automationOperation("pause", { automationID: id }));
  for (const options of [{ limit: 50 }, { cursor: "next" }, { project: "prj_original" }, { directory: "" }, { directory: "\n" }, { sessionID: "aut_other" }]) assert.throws(() => automationOperation("list", options));
  assert.throws(() => automationOperation("resume", { automationID: "aut_original", directory: "/work" }));
  assert.throws(() => automationOperation("list", { directory: "é".repeat(2049) }));
});

test("automation capability checks require a sufficiently new stable connector", () => {
  for (const version of [null, "", "0.1.3", "0.1.4-beta", "garbage", "0.0.99"]) assert.equal(supportsAutomations(version), false, String(version));
  for (const version of ["0.1.4", "0.1.5", "0.2.0", "1.0.0", "0.1.4+local"]) assert.equal(supportsAutomations(version), true, version);
});

test("full automation definitions preserve time, timezone and all supported action/trigger types", () => {
  const values = [
    info(),
    info("aut_code", { trigger: { type: "every", every: "15 seconds", tz: "UTC" }, action: { type: "code", code: "return {state: 1}", args: [1, null, false] }, state: false, lastOutput: "", lastOutcome: "failed", running: true }),
    info("aut_event", { trigger: { type: "event", server: "mcp", event: "changed", args: { resource: "build" } }, action: { type: "shell", command: "build --check" }, status: "paused", expires: NOW + 200000 }),
    info("aut_child", { trigger: { type: "at", at: "2027-01-01T10:00:00Z" }, action: { type: "prompt", prompt: "Go", to: { subagent: "worker", model: "provider/model#fast" } }, status: "done" }),
  ];
  assert.deepEqual(automationList(listResponse(...values)), values);
  assert.equal(automationInfo(detailResponse(values[0]), values[0].id).time.created, NOW - 86400000);
  assert.equal(automationInfo(detailResponse(values[0])).trigger.tz, undefined);
  assert.equal(automationInfo(detailResponse(values[0])).tz, "Europe/Berlin");
});

test("malformed, incomplete and inconsistent automation responses never become an empty list or a confirmed item", () => {
  for (const payload of [undefined, "<html>OpenCode 1</html>", [], { data: {} }, { data: [info(), info()] }, { data: [info()], cursor: { next: "more" } }]) assert.throws(() => automationList(payload), AutomationContractError);
  for (const other of [
    { id: "ses_wrong" }, { status: "running" }, { runCount: -1 }, { runCount: 2.5 }, { running: "true" },
    { time: { created: null, updated: NOW } }, { lastRunAt: Infinity }, { expires: "tomorrow" },
    { trigger: { type: "mystery" } }, { action: { type: "code", code: 123 } },
    { action: { type: "prompt", prompt: "hello", to: { session: "ses_a", subagent: "worker" } } },
    { action: { type: "prompt", prompt: "hello", to: { session: "ses_a", model: "p/m" } } },
  ]) assert.throws(() => automationInfo(detailResponse(info("aut_original", other))), AutomationContractError);
  assert.throws(() => automationInfo(detailResponse(info()), "aut_other"), AutomationContractError);
  assert.throws(() => automationInfo(info()), AutomationContractError);
  assert.deepEqual(automationList({ data: [] }), []);
});

test("one full collection loads all computers' automation definitions with local search and bounded rendering", async () => {
  const values = Array.from({ length: 65 }, (_, i) => info("aut_" + i, { name: "Task " + i, directory: i === 64 ? "/other/project" : "/project", status: i === 64 ? "paused" : "active" }));
  const f = fixture(async command => { assert.equal(command.path, BASE); return listResponse(...values); });
  try {
    f.view.setDevices([device(), device("computer_b"), device("revoked", { revoked: true })], "computer_a");
    await f.view.setActive(true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].options.deviceID, "computer_a");
    assert.equal(f.$("automations-list").querySelectorAll("button").length, 50);
    assert.equal(f.$("automations-more").hidden, false);
    f.$("automations-more").click();
    assert.equal(f.$("automations-list").querySelectorAll("button").length, 65);
    assert.equal(f.calls.length, 1);
    assert.equal(f.$("automations-device").querySelector('[value="revoked"]'), null);
    f.$("automations-search").value = "/other";
    f.$("automations-search").dispatchEvent(new f.dom.window.Event("input"));
    assert.equal(f.$("automations-list").querySelectorAll("button").length, 1);
    f.$("automations-filter").value = "active";
    f.$("automations-filter").dispatchEvent(new f.dom.window.Event("change"));
    assert.match(f.$("automations-list").textContent, /No automations match/);
    f.view.setDevices([device(), device("computer_b")], "computer_b");
    assert.equal(f.$("automations-device").value, "computer_a", "workspace preference updates do not replace independent selection");
    assert.equal(f.calls.length, 1);
  } finally { f.close(); }
});

test("read-only details display schedules and source text safely, keeping execution separate from enablement", async () => {
  const source = '<img src=x onerror="window.attacked=true">\n<script>bad()</script>';
  const values = [
    info("aut_prompt", { name: source, lastOutput: source, action: { type: "prompt", prompt: source, to: { subagent: "worker", model: "p/m" } } }),
    info("aut_shell", { status: "paused", running: true, action: { type: "shell", command: source }, trigger: { type: "event", server: "mcp", event: "job", args: { value: source } } }),
    info("aut_code", { status: "done", action: { type: "code", code: source, args: { source } }, expires: NOW + 60000, lastOutcome: "expired" }),
  ];
  const f = fixture(async () => listResponse(...values));
  try {
    f.view.setDevices([device()]); await f.view.setActive(true);
    assert.equal(f.$("automations-detail").querySelectorAll("img,script,iframe").length, 0);
    assert.equal(f.$("automations-detail").querySelector("pre").textContent, source);
    assert.match(f.$("automations-detail").textContent, /Europe\/Berlin/);
    assert.match(f.$("automations-detail").textContent, /Subagent: worker/);
    assert.doesNotMatch(f.$("automations-detail").textContent, /Running now/);
    f.select("aut_shell");
    assert.match(f.$("automations-detail").textContent, /Paused/);
    assert.match(f.$("automations-detail").textContent, /Running now/);
    assert.match(f.$("automations-detail").textContent, /Event arguments/);
    f.select("aut_code");
    assert.equal(f.$("automation-control"), null);
    assert.match(f.$("automations-detail").textContent, /Action arguments/);
    assert.equal(f.$("automations-detail").querySelectorAll("input,textarea").length, 0);
  } finally { f.close(); }
});

test("offline and old connectors show a concrete prerequisite before issuing any OpenCode calls", async () => {
  const f = fixture(async () => listResponse(info()));
  try {
    f.view.setDevices([device("computer_a", { version: "0.1.3" })]);
    await f.view.setActive(true); await f.view.load();
    assert.equal(f.calls.length, 0);
    assert.match(f.$("automations-notice").textContent, /0\.1\.4/);
    f.view.setDevices([device()]); await flush();
    assert.equal(f.calls.length, 1);
    assert.equal(f.$("automation-control").disabled, false);
    f.view.setDevices([device("computer_a", { online: false })]);
    assert.match(f.$("automations-notice").textContent, /offline/);
    assert.equal(f.$("automation-control").disabled, true);
    assert.match(f.$("automations-detail").textContent, /Daily build/);
    await f.view.load(); assert.equal(f.calls.length, 1);
  } finally { f.close(); }
});

test("missing OpenCode 2 endpoints and HTML responses are reported as unsupported rather than empty", async () => {
  for (const response of [Object.assign(new Error("not found"), { status: 404 }), "<!doctype html><title>OpenCode</title>"]) {
    const f = fixture(async () => { if (response instanceof Error) throw response; return response; });
    try {
      f.view.setDevices([device()]); await f.view.setActive(true);
      assert.match(f.$("automations-notice").textContent, /not available|unsupported automation/);
      assert.doesNotMatch(f.$("automations-list").textContent, /No automations were reported/);
      assert.equal(f.$("automation-control"), null);
    } finally { f.close(); }
  }
});

test("pause reads the original item freshly, confirms its exact name/device, and sends one empty-body mutation", async () => {
  let state = info();
  const f = fixture(async command => {
    if (command.path === BASE) return listResponse(state);
    if (command.method === "GET") return detailResponse(state);
    assert.deepEqual(command, { method: "POST", path: BASE + "/aut_original/pause", body: null });
    state = { ...state, status: "paused" }; return detailResponse(state);
  });
  try {
    f.view.setDevices([device()]); await f.view.setActive(true);
    f.$("automation-control").click(); await flush();
    assert.deepEqual(f.calls.map(call => call.command.method), ["GET", "GET", "POST"]);
    assert.equal(f.confirmations.length, 1);
    assert.equal(f.confirmations[0][1].params.name, "Daily build");
    assert.equal(f.confirmations[0][1].params.computer, device().name);
    assert.match(t(f.confirmations[0][1].key, f.confirmations[0][1].params), /already started.*may continue/);
    assert.match(f.$("automations-notice").textContent, /is paused/);
    assert.equal(f.$("automation-control").dataset.action, "resume");
  } finally { f.close(); }
});

test("resume describes immediate missed/event runs, and cancellation sends no mutation", async () => {
  const state = info("aut_original", { status: "paused", trigger: { type: "at", at: "2026-01-01T00:00:00Z" } });
  const f = fixture(async command => command.path === BASE ? listResponse(state) : detailResponse(state), async () => false);
  try {
    f.view.setDevices([device()]); await f.view.setActive(true);
    f.$("automation-control").click(); await flush();
    assert.equal(f.confirmations.length, 1);
    assert.match(f.confirmations[0][1].key, /execute immediately/);
    assert.equal(f.calls.filter(call => call.command.method === "POST").length, 0);
    assert.equal(f.$("automation-control").disabled, false);
  } finally { f.close(); }
});

test("a changed status observed by the preflight read prevents a stale control action", async () => {
  const f = fixture(async command => command.path === BASE ? listResponse(info()) : detailResponse(info("aut_original", { status: "done" })));
  try {
    f.view.setDevices([device()]); await f.view.setActive(true);
    f.$("automation-control").click(); await flush();
    assert.equal(f.confirmations.length, 0);
    assert.equal(f.calls.length, 2);
    assert.equal(f.$("automation-control"), null);
    assert.match(f.$("automations-notice").textContent, /status changed/);
  } finally { f.close(); }
});

test("a device switch discards an old detail read and cannot confirm or send its mutation", async () => {
  const oldDetail = deferred();
  const f = fixture(async (command, options) => {
    if (command.path !== BASE) return oldDetail.promise;
    return listResponse(info(options.deviceID === "computer_a" ? "aut_original" : "aut_other", { name: options.deviceID }));
  });
  try {
    f.view.setDevices([device(), device("computer_b")]); await f.view.setActive(true);
    f.$("automation-control").click(); await flush();
    f.choose("computer_b"); await flush();
    assert.equal(f.calls[1].options.signal.aborted, true);
    oldDetail.resolve(detailResponse(info())); await flush();
    assert.equal(f.confirmations.length, 0);
    assert.equal(f.calls.filter(call => call.command.method === "POST").length, 0);
    assert.match(f.$("automations-detail").textContent, /computer_b/);
    assert.doesNotMatch(f.$("automations-detail").textContent, /Daily build/);
  } finally { f.close(); }
});

test("approval arriving after navigation, disconnection or connector downgrade cannot send a mutation", async () => {
  for (const change of [f => f.view.setActive(false), f => f.view.setDevices([device("computer_a", { online: false })]), f => f.view.setDevices([device("computer_a", { version: "0.1.3" })])]) {
    const approval = deferred();
    const f = fixture(async command => command.path === BASE ? listResponse(info()) : detailResponse(info()), () => approval.promise);
    try {
      f.view.setDevices([device()]); await f.view.setActive(true);
      f.$("automation-control").click(); await flush();
      assert.equal(f.confirmations.length, 1);
      change(f); approval.resolve(true); await flush();
      assert.equal(f.calls.filter(call => call.command.method === "POST").length, 0);
    } finally { f.close(); }
  }
});

test("a dispatched mutation's late response cannot overwrite a newly selected computer", async () => {
  const mutation = deferred();
  const f = fixture(async (command, options) => {
    if (command.method === "POST") return mutation.promise;
    const value = info(options.deviceID === "computer_a" ? "aut_original" : "aut_other", { name: options.deviceID });
    return command.path === BASE ? listResponse(value) : detailResponse(value);
  });
  try {
    f.view.setDevices([device(), device("computer_b")]); await f.view.setActive(true);
    f.$("automation-control").click(); await flush();
    assert.equal(f.calls.filter(call => call.command.method === "POST").length, 1);
    f.choose("computer_b"); await flush();
    mutation.resolve(detailResponse(info("aut_original", { status: "paused" }))); await flush();
    assert.match(f.$("automations-detail").textContent, /computer_b/);
    assert.equal(f.$("automation-control").dataset.action, "pause");
    assert.doesNotMatch(f.$("automations-notice").textContent, /is paused/);
    assert.equal(f.calls.filter(call => call.command.method === "POST").length, 1);
  } finally { f.close(); }
});

test("an uncertain mutation is reconciled with exactly one GET and never replayed", async () => {
  let write = false;
  const f = fixture(async command => {
    if (command.path === BASE) return listResponse(info());
    if (command.method === "POST") { write = true; throw Object.assign(new Error("delivery unknown"), { status: 504 }); }
    return detailResponse(info("aut_original", { status: write ? "paused" : "active" }));
  });
  try {
    f.view.setDevices([device()]); await f.view.setActive(true);
    f.$("automation-control").click(); await flush();
    assert.deepEqual(f.calls.map(call => call.command.method), ["GET", "GET", "POST", "GET"]);
    assert.match(f.$("automations-notice").textContent, /result was not confirmed/);
    assert.match(f.$("automations-notice").textContent, /currently reports Paused/);
    assert.match(f.$("automations-notice").textContent, /not repeated/);
    assert.doesNotMatch(f.$("automations-notice").textContent, /is paused/);
    assert.equal(f.$("automation-control").dataset.action, "resume");
  } finally { f.close(); }
});

test("failed reconciliation keeps last-known values disabled until a fresh successful collection", async () => {
  let write = false;
  const f = fixture(async command => {
    if (command.path === BASE) return listResponse(info());
    if (command.method === "POST") { write = true; throw new Error("lost response"); }
    if (write) throw new Error("offline");
    return detailResponse(info());
  });
  try {
    f.view.setDevices([device()]); await f.view.setActive(true);
    f.$("automation-control").click(); await flush();
    assert.equal(f.calls.length, 4);
    assert.equal(f.$("automation-control").disabled, true);
    assert.match(f.$("automations-detail").textContent, /Daily build/);
    assert.match(f.$("automations-notice").textContent, /Refresh successfully/);
    await f.view.load();
    assert.equal(f.$("automation-control").disabled, false);
    assert.equal(f.calls.filter(call => call.command.method === "POST").length, 1);
  } finally { f.close(); }
});

test("a malformed or different-ID acknowledgement never establishes mutation success", async () => {
  for (const bad of ["", { data: info("aut_someone_else", { status: "paused" }) }, { data: { id: "aut_original", status: "paused" } }]) {
    const f = fixture(async command => command.path === BASE ? listResponse(info()) : command.method === "POST" ? bad : detailResponse(info()));
    try {
      f.view.setDevices([device()]); await f.view.setActive(true);
      f.$("automation-control").click(); await flush();
      assert.deepEqual(f.calls.map(call => call.command.method), ["GET", "GET", "POST", "GET"]);
      assert.match(f.$("automations-notice").textContent, /not confirmed/);
      assert.equal(f.$("automation-control").dataset.action, "pause");
      assert.doesNotMatch(f.$("automations-detail").textContent, /aut_someone_else/);
    } finally { f.close(); }
  }
});

test("failed reads preserve a stale visual snapshot and disable scheduling controls", async () => {
  let fail = false;
  const f = fixture(async () => { if (fail) throw new Error("network down"); return listResponse(info()); });
  try {
    f.view.setDevices([device()]); await f.view.setActive(true);
    fail = true; await f.view.load();
    assert.match(f.$("automations-detail").textContent, /Daily build/);
    assert.equal(f.$("automation-control").disabled, true);
    assert.match(f.$("automations-notice").textContent, /network down/);
    assert.match(f.$("automations-updated").textContent, /Last successful refresh/);
    fail = false; await f.view.load();
    assert.equal(f.$("automation-control").disabled, false);
  } finally { f.close(); }
});

test("collection requests coalesce and late previous-device snapshots cannot replace the current one", async () => {
  const a = deferred(), b = deferred();
  const f = fixture((command, options) => options.deviceID === "computer_a" ? a.promise : b.promise);
  try {
    f.view.setDevices([device(), device("computer_b")]);
    const first = f.view.setActive(true), same = f.view.load();
    assert.equal(first, same);
    assert.equal(f.calls.length, 1);
    f.choose("computer_b"); const second = f.view.load();
    b.resolve(listResponse(info("aut_b", { name: "New computer" }))); await second;
    a.resolve(listResponse(info("aut_a", { name: "Old computer" }))); await first;
    assert.match(f.$("automations-detail").textContent, /New computer/);
    assert.doesNotMatch(f.$("automations-detail").textContent, /Old computer/);
    assert.equal(f.calls[0].options.signal.aborted, true);
  } finally { f.close(); }
});

test("polling is bounded to the active visible view, and hidden-view results remain stale", async () => {
  const timers = new Map(); let serial = 0;
  const f = fixture(async () => listResponse(info()));
  f.dom.window.setTimeout = (fn, delay) => { const id = ++serial; timers.set(id, { fn, delay }); return id; };
  f.dom.window.clearTimeout = id => timers.delete(id);
  try {
    f.view.setDevices([device()]); await f.view.load();
    assert.equal(f.calls.length, 0);
    await f.view.setActive(true);
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].delay, 30000);
    const [id, timer] = [...timers][0]; timers.delete(id); timer.fn(); await flush();
    assert.equal(f.calls.length, 2);
    Object.defineProperty(f.document, "hidden", { configurable: true, value: true });
    f.document.dispatchEvent(new f.dom.window.Event("visibilitychange"));
    assert.equal(timers.size, 0);
    await f.view.load(); assert.equal(f.calls.length, 2);
    Object.defineProperty(f.document, "hidden", { configurable: true, value: false });
    f.document.dispatchEvent(new f.dom.window.Event("visibilitychange")); await flush();
    assert.equal(f.calls.length, 3);
    await f.view.setActive(false);
    assert.equal(timers.size, 0);
  } finally { f.close(); }
});

test("changing language updates automation controls and facts without translating source content", async () => {
  const f = fixture(async () => listResponse(info("aut_original", { name: "Pause automation", action: { type: "prompt", prompt: "Schedule enabled", to: { session: "ses_original" } } })));
  try {
    f.view.setDevices([device()]); await f.view.setActive(true);
    setLanguage("de", { document: f.document, persist: false });
    assert.equal(f.$("automation-control").textContent, "Automation pausieren");
    assert.equal(f.$("automations-detail").querySelector("h2").textContent, "Pause automation");
    assert.equal(f.$("automations-detail").querySelector("pre").textContent, "Schedule enabled");
    assert.match(f.$("automations-detail").textContent, /Zeitplan aktiv/);
    assert.equal(f.calls.length, 1);
    setLanguage("en", { document: f.document, persist: false });
  } finally { f.close(); }
});

test("device inventory refresh preserves automation detail focus and source scroll without a new read", async () => {
  const f = fixture(async () => listResponse(info()));
  try {
    f.$("view-automations").hidden = false;
    f.view.setDevices([device()]); await f.view.setActive(true);
    f.$("automation-control").focus();
    const before = f.$("automations-detail").querySelector("pre");
    before.scrollTop = 120;
    before.scrollLeft = 40;
    f.view.setDevices([device()]);
    assert.equal(f.document.activeElement.id, "automation-control");
    let block = f.$("automations-detail").querySelector("pre");
    assert.equal(block.scrollTop, 120);
    assert.equal(block.scrollLeft, 40);
    assert.equal(block.tabIndex, 0);
    block.focus();
    f.view.setDevices([device()]);
    block = f.$("automations-detail").querySelector("pre");
    assert.equal(f.document.activeElement, block);
    assert.equal(block.scrollTop, 120);
    assert.equal(f.calls.length, 1);
  } finally { f.close(); }
});
