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
const index = await readFile(new URL("../server/minicodebridge/templates/index.html", import.meta.url), "utf8");
const statistics = await readFile(new URL("../server/minicodebridge/templates/statistics.html", import.meta.url), "utf8");

async function setup(t, isAdmin = false) {
  const dom = new JSDOM(index.replace("{% include 'statistics.html' %}", statistics), {
    url: "https://bridge.example.test/", pretendToBeVisual: true,
  });
  const calls = { statistics: [], automations: [], monitoring: [], selections: [], devices: [], api: [] };
  const view = name => ({
    setActive(value) { calls[name].push(value); },
    setDevices(value, preferred) { calls.devices.push({ name, value, preferred }); },
    selectDevice(id) { calls.selections.push(id); },
    destroy() {},
  });
  const imports = {
    ...opencode, ...i18n, ...activity, DeviceRequestQueue, renderMonitoringSummary,
    createStatisticsView: () => view("statistics"),
    createAutomationsView: () => view("automations"),
    createMonitoringView: () => view("monitoring"),
    createQuestionsView: () => ({ setActive() {}, setContext() {}, load() {}, waiting() { return false; }, destroy() {} }),
    initializeWorkspaceLayout: () => ({ onViewChange() {}, onSessionChange() {}, focusControl() {}, refreshModelStatus() {}, refreshComposer() {} }),
    document: dom.window.document, window: dom.window, Option: dom.window.Option,
    setInterval: () => 1, clearInterval() {},
  };
  const program = source.replace(/^import .*;\n/gm, "").replace(/\nstart\(\);\s*$/, `
    return { state, start, showView, renderDevices, refreshDevices, changePassword,
      setAPI(value) { api = value; }, setConfirmAction(value) { confirmAction = value; } };
  `);
  const app = new Function(...Object.keys(imports), program)(...Object.values(imports));
  app.setAPI(async (path, options) => {
    calls.api.push({ path, options });
    if (path === "/api/me") return { id: "user_fixture", username: "fixture", is_admin: isAdmin, csrf_token: "fixture-only" };
    if (path === "/api/devices") return { devices: app.state.devices };
    throw new Error("Unexpected request: " + path);
  });
  await app.start();
  t.after(() => dom.window.close());
  return { app, calls, document: dom.window.document, dom };
}

test("ordinary accounts get owned-computer statistics while administrator views remain protected", async t => {
  const { app, calls, document } = await setup(t);
  assert.equal(document.getElementById("statistics-nav").hidden, false);
  assert.equal(document.getElementById("admin-nav").hidden, true);
  assert.equal(document.getElementById("server-statistics").hidden, true);
  assert.equal(document.getElementById("monitoring-history").parentElement.id, "view-statistics");
  assert.equal(document.getElementById("monitoring-history").hidden, false);
  assert.equal(document.getElementById("server-statistics").contains(document.getElementById("monitoring-history")), false);
  app.showView("statistics");
  assert.equal(document.getElementById("view-statistics").hidden, false);
  assert.equal(calls.monitoring.at(-1), "statistics");
  assert.equal(calls.statistics.at(-1), false);
  app.showView("admin");
  assert.equal(app.state.view, "statistics");
  assert.deepEqual(calls.api.map(call => call.path), ["/api/me", "/api/devices"]);
});

test("administrator statistics activate alongside the same owner-scoped computer history", async t => {
  const { app, calls, document } = await setup(t, true);
  assert.equal(document.getElementById("server-statistics").hidden, false);
  assert.equal(document.getElementById("server-statistics").parentElement.id, "view-statistics");
  assert.equal(document.getElementById("monitoring-history").parentElement.id, "view-statistics");
  const sections = [...document.getElementById("view-statistics").children];
  assert.ok(sections.indexOf(document.getElementById("server-statistics")) < sections.indexOf(document.getElementById("monitoring-history")));
  app.showView("statistics");
  assert.equal(calls.monitoring.at(-1), "statistics");
  assert.equal(calls.statistics.at(-1), true);
  app.showView("automations");
  assert.equal(calls.statistics.at(-1), false);
  assert.equal(calls.monitoring.at(-1), null);
  assert.equal(calls.automations.at(-1), true);
  assert.equal(document.getElementById("view-automations").hidden, false);
});

test("management navigation and compact card summaries preserve the original workspace and draft", async t => {
  const { app, calls, document } = await setup(t);
  app.state.device = { id: "device_original", name: "Original", online: true, revoked: false, version: "0.1.4",
    monitoring: { supported: true, online: true, stale: false, received_at: Math.floor(Date.now() / 1000), cpu_percent: 12, memory_available_bytes: 8 * 1024 ** 3, agent_total: 3, agents_available: true, agents_complete: true } };
  app.state.devices = [app.state.device, { id: "device_other", name: "Other <img onerror=alert(1)>", online: false, revoked: false, version: "0.1.4" }];
  app.state.project = { id: "project_original" };
  app.state.session = { id: "ses_original" };
  app.state.drafts.set("original", "Unsent draft");
  document.getElementById("prompt-input").value = "Unsent draft";
  const scope = app.state.scope;
  app.renderDevices();
  app.showView("automations");
  app.showView("statistics");
  app.showView("devices");
  assert.equal(document.querySelectorAll(".device-card .monitor-summary").length, 2);
  assert.match(document.querySelector(".device-card .monitor-summary").textContent, /12 %/);
  assert.match(document.querySelector(".device-card .monitor-summary").textContent, /8 GiB/);
  assert.equal([...document.querySelectorAll(".device-card button")].some(button => button.textContent === "Computer details"), false);
  assert.equal(document.querySelectorAll(".device-card-actions button").length, 4);
  assert.equal(document.getElementById("monitoring-current"), null);
  assert.equal(calls.monitoring.at(-1), null);
  assert.deepEqual(calls.selections, []);
  assert.equal(app.state.device.id, "device_original");
  assert.equal(app.state.project.id, "project_original");
  assert.equal(app.state.session.id, "ses_original");
  assert.equal(app.state.scope, scope);
  assert.equal(document.getElementById("prompt-input").value, "Unsent draft");
  assert.equal(document.querySelectorAll(".device-card img").length, 0);
});

test("card refresh keeps project disclosures open and preserves keyboard focus without extra monitoring requests", async t => {
  const { app, calls, document } = await setup(t);
  const metrics = total => ({ supported: true, online: true, stale: false, received_at: Math.floor(Date.now() / 1000),
    cpu_percent: 12, memory_available_bytes: 8 * 1024 ** 3, agent_total: null, agent_observed: total,
    agents_available: true, agents_complete: false, errors: ["v1_scope_incomplete"],
    agent_projects: [{ id: "original_project", label: "Original project", total, busy: total, retry: 0, running: 0, partial: true }] });
  const original = { id: "device_original", name: "Original", online: true, revoked: false, version: "0.1.5", monitoring: metrics(2) };
  const other = { ...original, id: "device_other", name: "Other" };
  app.state.devices = [original, other]; app.state.device = original;
  app.state.project = { id: "project_original" }; app.state.session = { id: "ses_original" };
  document.getElementById("prompt-input").value = "Unsent draft";
  const scope = app.state.scope, requests = [];
  app.setAPI(async path => { requests.push(path); return { devices: [other, { ...original, monitoring: metrics(3) }] }; });
  app.renderDevices();
  app.showView("devices");
  const originalCard = () => document.querySelector('[data-device-id="device_original"]');
  const disclosure = originalCard().querySelector("details");
  disclosure.open = true;
  disclosure.querySelector("summary").focus();
  assert.equal(document.activeElement, disclosure.querySelector("summary"));
  disclosure.querySelector(".monitor-agent-projects").scrollTop = 17;
  await app.refreshDevices();
  const refreshed = originalCard().querySelector("details");
  assert.notEqual(refreshed, disclosure);
  assert.equal(refreshed.open, true);
  assert.equal(document.activeElement, refreshed.querySelector("summary"));
  assert.equal(refreshed.querySelector(".monitor-agent-projects").scrollTop, 17);
  assert.equal(originalCard().querySelector(".monitor-summary-metrics div:last-child dd").textContent, "≥ 3");
  assert.equal(document.querySelector('[data-device-id="device_other"] details').open, false);
  refreshed.querySelector(".monitor-agent-projects").focus();
  await app.refreshDevices();
  assert.equal(document.activeElement, originalCard().querySelector(".monitor-agent-projects"));
  assert.deepEqual(requests, ["/api/devices", "/api/devices"]);
  assert.deepEqual(calls.selections, []);
  assert.equal(app.state.device.id, "device_original");
  assert.equal(app.state.project.id, "project_original");
  assert.equal(app.state.session.id, "ses_original");
  assert.equal(app.state.scope, scope);
  assert.equal(document.getElementById("prompt-input").value, "Unsent draft");
});

test("revoked devices disappear from cards, counters and every management selector input", async t => {
  const { app, calls, document } = await setup(t);
  const revoked = { id: "revoked", name: "Zombie computer", online: false, revoked: true };
  const offline = { id: "offline", name: "Retained offline computer", online: false, revoked: false };
  app.state.devices = [revoked, offline]; app.renderDevices();
  assert.equal(document.querySelectorAll(".device-card").length, 1);
  assert.equal(document.querySelector(".device-card").dataset.deviceId, "offline");
  assert.equal(document.getElementById("device-count").textContent, "1");
  assert.equal(document.querySelector('#device-select [value="revoked"]'), null);
  for (const update of calls.devices.slice(-2)) assert.deepEqual(update.value.map(value => value.id), ["offline"]);
  app.state.devices = [revoked]; app.renderDevices();
  assert.equal(document.querySelectorAll(".device-card").length, 0);
  assert.ok(document.querySelector(".device-empty"));
  assert.equal(document.getElementById("device-count").textContent, "0");
});

test("revoking a selected computer preserves its draft and a late list cannot restore its card", async t => {
  const { app, document } = await setup(t);
  const original = { id: "device_original", name: "Original", online: true, revoked: false, version: "0.1.4" };
  const other = { id: "device_other", name: "Other", online: false, revoked: false };
  app.state.devices = [original, other]; app.state.device = original;
  app.state.project = { id: "project_original" }; app.state.session = { id: "ses_original" };
  document.getElementById("prompt-input").value = "Unsent original draft";
  let closed = 0;
  app.state.source = { close() { closed++; } };
  const signal = app.state.readAbort.signal;
  let release;
  app.setAPI(path => path === "/api/devices"
    ? new Promise(resolve => { release = resolve; })
    : Promise.resolve({ ok: true }));
  let confirmation;
  app.setConfirmAction(async (...args) => { confirmation = args; return true; });
  app.renderDevices();
  const pending = app.refreshDevices();
  const remove = document.querySelector('[data-device-id="device_original"] .button.ghost');
  assert.equal(remove.textContent, "Remove");
  remove.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(confirmation[0], "Remove computer?");
  assert.equal(confirmation[2], "Remove");
  assert.match(i18n.t(confirmation[1].key, confirmation[1].params), /Original will be removed from this account and its connector disconnected/);
  assert.match(i18n.t(confirmation[1].key, confirmation[1].params), /new pairing code/);
  assert.equal(app.state.device, null);
  assert.equal(app.state.session, null);
  assert.equal(closed, 1);
  assert.equal(signal.aborted, true);
  assert.equal(app.state.drafts.get("device_original:ses_original"), "Unsent original draft");
  assert.equal(document.querySelector('[data-device-id="device_original"]'), null);
  release({ devices: [original, other] }); await pending;
  assert.equal(document.querySelector('[data-device-id="device_original"]'), null);
  assert.equal(document.querySelector('#device-select [value="device_original"]'), null);
  assert.deepEqual(app.state.devices.map(value => value.id), ["device_other"]);
});

test("an already-offline selected computer removed by another browser clears identity and preserves its own draft", async t => {
  const { app, document } = await setup(t);
  app.state.device = { id: "removed", name: "Removed", online: false, revoked: false };
  app.state.devices = [app.state.device]; app.state.session = { id: "ses_removed" };
  app.state.project = { id: "project_removed" };
  document.getElementById("prompt-input").value = "Keep this draft";
  app.setAPI(async () => ({ devices: [] }));
  await app.refreshDevices();
  assert.equal(app.state.device, null);
  assert.equal(app.state.project, null);
  assert.equal(app.state.session, null);
  assert.equal(app.state.drafts.get("removed:ses_removed"), "Keep this draft");
  assert.ok(document.querySelector(".device-empty"));
  assert.equal(document.getElementById("device-count").textContent, "0");
});

test("password rotation suspends management polling and resumes it only after a failed rotation", async t => {
  const { app, calls, document } = await setup(t);
  app.showView("automations");
  document.getElementById("current-account-password").value = "old";
  document.getElementById("new-account-password").value = "new";
  document.getElementById("confirm-account-password").value = "new";
  let reject;
  app.setAPI(() => new Promise((resolve, fail) => { reject = fail; }));
  const changing = app.changePassword({ preventDefault() {} });
  assert.equal(app.state.passwordBusy, true);
  assert.equal(calls.automations.at(-1), false);
  assert.equal(calls.monitoring.at(-1), null);
  assert.equal(calls.statistics.at(-1), false);
  reject(Object.assign(new Error("Incorrect current password."), { status: 400 }));
  await changing;
  assert.equal(app.state.passwordBusy, false);
  assert.equal(calls.automations.at(-1), true);
  assert.equal(calls.monitoring.at(-1), null);
});
