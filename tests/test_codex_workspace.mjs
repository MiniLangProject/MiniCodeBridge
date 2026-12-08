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
const threadId = "01962000-aaaa-7000-8000-000000000001";
const codexThread = { id: threadId, name: "Codex original", cwd: "/remote/original", projectId: "codex-project", modelProvider: "openai", model: "codex-model", environments: [{ environmentId: "remote-original", cwd: "/remote/original", runtimeWorkspaceRoots: [] }], status: { type: "idle" } };
const openSession = { id: threadId, title: "OpenCode original", directory: "/local/opencode" };
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) { for (let i = 0; i < 50 && !predicate(); i++) await flush(); assert.ok(predicate(), "asynchronous action completed"); }

function fixture(t) {
  const dom = new JSDOM(template, { url: "https://bridge.test/", pretendToBeVisual: true }), document = dom.window.document;
  for (const dialog of document.querySelectorAll("dialog")) {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new dom.window.Event("close")); };
  }
  const imports = { ...opencode, ...i18n, ...activity, DeviceRequestQueue, renderMonitoringSummary, document, window: dom.window, Option: dom.window.Option,
    EventSource: class { addEventListener() {} close() {} }, renderConversation: (target, messages) => { target.textContent = messages.map(message => message.parts.map(part => part.text || "").join(" ")).join("\n"); } };
  const program = source.replace(/^import .*;\n/gm, "").replace(/\nstart\(\);\s*$/, `
    return { state, selectDevice, selectProject, selectSession, createConversation, bindEvents, sendMessage, renderServicePicker,
      setAPI(value) { api = value; }, stop() { state.readAbort.abort(); state.activity?.abort.abort(); state.source?.close(); } };
  `);
  const app = new Function(...Object.keys(imports), program)(...Object.values(imports));
  app.state.devices = [{ id: "device-original", name: "Original computer", online: true, version: "0.1.7", services: ["opencode", "codex"] }];
  const calls = [];
  let handler;
  const envelope = (body, status = 200) => ({ status, body: JSON.stringify(body) });
  const base = async (url, options) => {
    const command = options.data;
    if (url.endsWith("/codex")) {
      if (command.method === "bridge/status") return envelope({ connected: true, configured: true });
      if (command.method === "project/list") return envelope({ data: [{ id: "codex-project", name: "Codex project", roots: [{ path: "/remote/original" }], metadata: {} }] });
      if (command.method === "thread/list") return envelope({ data: [codexThread] });
      if (["thread/read", "thread/resume"].includes(command.method)) return envelope({ thread: codexThread });
      if (command.method === "thread/items/list") return envelope({ data: [{ item: { id: "codex-message-original", type: "agentMessage", text: "Codex saved history" }, turnId: "turn-original" }] });
      if (command.method === "model/list") return envelope({ data: [{ id: "catalog-id", model: "codex-model", displayName: "Codex model" }] });
      if (command.method === "thread/start") return envelope({ thread: { ...codexThread, id: "new-original-id", cwd: command.params.cwd, environments: [{ environmentId: "local", cwd: command.params.cwd }] } });
      if (command.method === "turn/start") return envelope({ turn: { id: "new-turn" } });
    } else if (url.endsWith("/request")) {
      const path = new URL("https://fixture" + command.path).pathname;
      if (path === "/api/info") return envelope({ version: 2 });
      if (path === "/api/project") return envelope({ data: [{ id: "opencode-project", name: "OpenCode project", directory: "/local/opencode" }] });
      if (path === "/api/session") return envelope({ data: [openSession] });
      if (path === "/api/session/active") return envelope({ data: {} });
      if (path === "/api/session/" + threadId) return envelope({ data: openSession });
      if (path === "/api/session/" + threadId + "/message") return envelope({ data: [{ info: { id: "opencode-message", role: "assistant" }, parts: [{ type: "text", text: "OpenCode saved history" }] }] });
      if (path === "/api/model") return envelope({ data: [{ id: "opencode-model", providerID: "provider" }] });
    }
    throw new Error("Unexpected request " + JSON.stringify(command));
  };
  handler = base;
  app.setAPI(async (url, options) => { calls.push({ url, command: options.data }); return handler(url, options); });
  t.after(() => { app.stop(); dom.window.close(); });
  app.bindEvents();
  return { app, document, dom, calls, base, envelope, setHandler(value) { handler = value; } };
}

test("one computer exposes both services directly below its selector and unavailable services never fall back", async t => {
  const f = fixture(t);
  await f.app.selectDevice("device-original", "opencode");
  const computer = f.document.getElementById("device-select"), service = f.document.getElementById("service-select");
  assert.ok(computer.compareDocumentPosition(service) & f.dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.deepEqual([...service.options].map(option => [option.value, option.disabled]), [["opencode", false], ["codex", false]]);
  f.app.state.devices[0].services = ["opencode"];
  const before = f.calls.length;
  await f.app.selectDevice("device-original", "codex");
  assert.equal(f.app.state.service, "codex");
  assert.equal(f.app.state.version, 0);
  assert.equal(f.calls.length, before, "no OpenCode request may substitute for unavailable Codex");
  assert.match(f.document.getElementById("empty-title").textContent, /unavailable/);
});

test("service changes isolate projects, history, drafts and model choices even with identical original thread IDs", async t => {
  const f = fixture(t), input = f.document.getElementById("prompt-input");
  await f.app.selectDevice("device-original", "opencode");
  await f.app.selectSession(f.app.state.sessions[0]);
  input.value = "Unsent OpenCode draft";
  f.app.state.modelChoices.set("device-original:" + threadId, { id: "opencode-choice", providerID: "original-provider" });
  await f.app.selectDevice("device-original", "codex");
  assert.equal(f.app.state.session, null);
  assert.equal(f.app.state.messages.size, 0);
  assert.equal(f.app.state.projects.some(project => project.id === "opencode-project"), false);
  await f.app.selectSession(f.app.state.sessions[0]);
  assert.equal(input.value, "");
  assert.equal(f.app.state.messages.has("codex-message-original"), true);
  assert.equal(f.app.state.messages.has("opencode-message"), false);
  input.value = "Unsent Codex draft";
  f.app.state.modelChoices.set("device-original:codex:" + threadId, { id: "codex-choice", providerID: "openai" });
  await f.app.selectDevice("device-original", "opencode");
  await f.app.selectSession(f.app.state.sessions[0]);
  assert.equal(input.value, "Unsent OpenCode draft");
  assert.equal(f.app.state.drafts.get("device-original:codex:" + threadId), "Unsent Codex draft");
  assert.equal(f.app.state.modelChoices.get("device-original:" + threadId).id, "opencode-choice");
  assert.equal(f.app.state.modelChoices.get("device-original:codex:" + threadId).id, "codex-choice");
});

test("late Codex project reads cannot overwrite a newly selected OpenCode workspace", async t => {
  const f = fixture(t); let release;
  f.setHandler((url, options) => options.data.method === "project/list" ? new Promise(resolve => { release = resolve; }) : f.base(url, options));
  const first = f.app.selectDevice("device-original", "codex").catch(error => { assert.equal(error.name, "AbortError"); });
  await until(() => Boolean(release));
  const second = f.app.selectDevice("device-original", "opencode");
  release(f.envelope({ data: [{ id: "late-codex-project", name: "Late Codex project", roots: [], metadata: {} }] }));
  await Promise.all([first, second]);
  assert.equal(f.app.state.service, "opencode");
  assert.deepEqual(f.app.state.projects.map(project => project.id), ["opencode-project"]);
  assert.equal(f.document.getElementById("project-select").textContent.includes("Late Codex project"), false);
});

test("unloaded Codex history remains readable/exportable while resume failure disables prompts", async t => {
  const f = fixture(t);
  f.setHandler((url, options) => options.data.method === "thread/resume" ? f.envelope({ error: "codex_thread_requires_local_resume", delivery: "not_sent" }, 409) : f.base(url, options));
  await f.app.selectDevice("device-original", "codex");
  await f.app.selectSession(f.app.state.sessions[0]);
  assert.equal(f.app.state.messages.has("codex-message-original"), true);
  assert.equal(f.document.getElementById("export-session-button").disabled, false);
  assert.equal(f.document.getElementById("prompt-input").disabled, true);
  assert.match(f.document.getElementById("composer-hint").textContent, /original environment/);
  f.document.getElementById("prompt-input").value = "Must not be sent";
  await f.app.sendMessage({ preventDefault() {} });
  assert.equal(f.calls.some(value => value.command.method === "turn/start"), false);
});

test("archived Codex history is not implicitly resumed or unarchived", async t => {
  const f = fixture(t); await f.app.selectDevice("device-original", "codex");
  f.app.state.archived = true;
  await f.app.selectProject(f.app.state.project.id);
  await f.app.selectSession(f.app.state.sessions[0]);
  assert.equal(f.calls.some(value => value.command.method === "thread/resume"), false);
  assert.equal(f.document.getElementById("prompt-input").disabled, true);
  assert.equal(f.document.getElementById("export-session-button").disabled, false);
  assert.match(f.document.getElementById("composer-hint").textContent, /Archived Codex/);
});

test("new Codex chat opens a local-scope dialog before any creation request", async t => {
  const f = fixture(t); await f.app.selectDevice("device-original", "codex");
  await f.app.createConversation();
  assert.equal(f.document.getElementById("codex-create-dialog").open, true);
  assert.equal(f.calls.some(value => value.command.method === "thread/start"), false);
  assert.match(f.document.getElementById("codex-create-description").textContent, /execute locally on Original computer/);
  await f.app.createConversation("relative/path");
  assert.equal(f.calls.some(value => value.command.method === "thread/start"), false);
  assert.match(f.document.getElementById("codex-create-notice").textContent, /absolute directory/);
  // Selecting another service invalidates the old create target and its dialog.
  await f.app.selectDevice("device-original", "opencode");
  assert.equal(f.document.getElementById("codex-create-dialog").open, false);
  assert.equal(f.app.state.codexCreateTarget, null);
});
