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
    initializeWorkspaceLayout: () => ({ onViewChange() {}, focusControl() {} }),
    document: dom.window.document, window: dom.window, Option: dom.window.Option,
    setInterval: () => 1, clearInterval() {},
  };
  const program = source.replace(/^import .*;\n/gm, "").replace(/\nstart\(\);\s*$/, `
    return { state, start, showView, renderDevices, changePassword,
      setAPI(value) { api = value; } };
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
  app.showView("statistics");
  assert.equal(calls.monitoring.at(-1), "statistics");
  assert.equal(calls.statistics.at(-1), true);
  app.showView("automations");
  assert.equal(calls.statistics.at(-1), false);
  assert.equal(calls.monitoring.at(-1), null);
  assert.equal(calls.automations.at(-1), true);
  assert.equal(document.getElementById("view-automations").hidden, false);
});

test("management navigation and computer detail selection preserve the original workspace and draft", async t => {
  const { app, calls, document } = await setup(t);
  app.state.device = { id: "device_original", name: "Original", online: true, revoked: false, version: "0.1.4" };
  app.state.devices = [app.state.device, { id: "device_other", name: "Other <img onerror=alert(1)>", online: false, revoked: false, version: "0.1.4" }];
  app.state.project = { id: "project_original" };
  app.state.session = { id: "ses_original" };
  app.state.drafts.set("original", "Unsent draft");
  document.getElementById("prompt-input").value = "Unsent draft";
  const scope = app.state.scope;
  app.renderDevices();
  app.showView("automations");
  app.showView("statistics");
  const details = [...document.querySelectorAll(".device-card button")].filter(button => button.textContent === "Computer details");
  assert.equal(details.length, 2);
  details[1].click();
  assert.equal(calls.selections.at(-1), "device_other");
  assert.equal(app.state.device.id, "device_original");
  assert.equal(app.state.project.id, "project_original");
  assert.equal(app.state.session.id, "ses_original");
  assert.equal(app.state.scope, scope);
  assert.equal(document.getElementById("prompt-input").value, "Unsent draft");
  assert.equal(document.querySelectorAll(".device-card img").length, 0);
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
