import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { codexApprovalReview, codexQuestion, codexQuestionResponse } from "../server/minicodebridge/static/codex-questions.mjs";
import { createQuestionsView } from "../server/minicodebridge/static/questions-view.mjs";
import { setLanguage } from "../server/minicodebridge/static/i18n.mjs";

const template = await readFile(new URL("../server/minicodebridge/templates/index.html", import.meta.url), "utf8");
const threadId = "01962000-aaaa-7000-8000-000000000001", childId = "01962000-aaaa-7000-8000-000000000002";
const request = (method = "item/tool/requestUserInput", params = {}, requestId = "opaque-pending-token") => ({ requestId, threadId: params.threadId || threadId, turnId: "turn-original", method,
  params: { threadId, turnId: "turn-original", itemId: "item-original", isBlocking: true, questions: [{ id: "original-question", header: "Original target", question: "Use the original repository?", options: [{ label: "Original option", description: "Original description" }], isOther: true }], ...params } });
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) { for (let i = 0; i < 50 && !predicate(); i++) await flush(); assert.ok(predicate(), "asynchronous action completed"); }
function fixture(t, value = request(), sessions = []) {
  const dom = new JSDOM(template, { url: "https://bridge.test", pretendToBeVisual: true }), document = dom.window.document;
  const calls = [], resolved = [];
  let pending = [value], transport, review = { data: [{ item: { id: "item-original", type: "fileChange", status: "inProgress", changes: [{ path: "/remote/original.txt", kind: { type: "update" }, diff: "+original change" }] }, turnId: "turn-original" }] };
  const base = async command => {
    if (command.action === "resume" || command.action === "session") return { id: command.options.sessionID, parentID: command.options.sessionID === childId ? threadId : null };
    if (command.method === "bridge/requests/list") return { data: pending.filter(item => item.threadId === command.params.threadId) };
    if (command.method === "thread/items/read") return review;
    if (command.method === "bridge/requests/respond") { pending = pending.filter(item => item.requestId !== command.params.requestId); return { resolved: true, delivery: "sent" }; }
    throw new Error("Unexpected request " + command.method);
  };
  transport = base;
  const view = createQuestionsView({ document, relay: async (command, options) => { calls.push({ command, options }); return transport(command, options); }, confirm: async () => true, onResolved: value => resolved.push(value) });
  const context = { deviceID: "device-original", online: true, connectorVersion: "0.1.7", version: 3, sessionID: threadId, directory: "/remote/original", sessions: [{ id: threadId }, ...sessions] };
  view.setContext(context); view.setActive(true);
  t.after(() => { view.destroy(); setLanguage("en", { persist: false, document }); dom.window.close(); });
  return { dom, document, view, context, calls, resolved, base, setPending(value) { pending = value; }, setTransport(value) { transport = value; }, setReview(value) { review = value; } };
}
const writes = f => f.calls.filter(value => value.command.method === "bridge/requests/respond");
function select(f, value) { const input = [...f.document.querySelectorAll(".question-card input")].find(input => input.value === value); assert.ok(input, value); input.checked = true; input.dispatchEvent(new f.dom.window.Event("change", { bubbles: true })); }
function submit(f) { f.document.querySelector(".question-card").dispatchEvent(new f.dom.window.Event("submit", { bubbles: true, cancelable: true })); }

test("Codex question uses original request/question/option IDs and no invented cancellation", async t => {
  const f = fixture(t); await f.view.load();
  assert.equal(f.document.querySelectorAll(".question-card input:checked").length, 0);
  assert.equal(f.document.querySelector('[data-question-control="cancel"]').hidden, true);
  assert.equal(f.view.waiting(), true);
  select(f, "Original option"); submit(f); await until(() => f.resolved.length === 1);
  assert.equal(writes(f).length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(writes(f)[0].command.params)), { threadId, requestId: "opaque-pending-token", response: { answers: { "original-question": { answers: ["Original option"] } } } });
  assert.equal(f.resolved[0].version, 3);
});

test("nonblocking Codex questions remain visible without locking the ordinary composer", async t => {
  const f = fixture(t, request(undefined, { isBlocking: false })); await f.view.load();
  assert.equal(f.view.waiting(), false);
  assert.equal(f.document.querySelectorAll(".question-card").length, 1);
  assert.match(f.document.querySelector(".question-card").textContent, /continue working/);
  assert.equal(writes(f).length, 0);
});

test("file approvals require exact authoritative patch and changing patches require review again", async t => {
  const f = fixture(t, request("item/fileChange/requestApproval", { grantRoot: "/remote" })); await f.view.load();
  assert.match(f.document.querySelector(".question-review pre").textContent, /original change/);
  assert.match(f.document.querySelector(".question-review pre").textContent, /grantRoot/);
  select(f, "accept");
  f.setReview({ data: [{ item: { id: "item-original", type: "fileChange", changes: [{ path: "/remote/original.txt", diff: "+changed after review" }] }, turnId: "turn-original" }] });
  submit(f); await until(() => f.document.querySelector(".question-review pre").textContent.includes("changed after review"));
  assert.equal(writes(f).length, 0);
  select(f, "accept"); submit(f); await until(() => f.resolved.length === 1);
  assert.deepEqual(writes(f)[0].command.params.response, { decision: "accept" });
  assert.ok(f.calls.some(value => value.command.method === "thread/items/read" && value.command.params.itemIds[0] === "item-original"));
});

test("missing file previews cannot be approved and persistent command grants are not offered", async t => {
  const original = codexQuestion(request("item/fileChange/requestApproval"), threadId);
  assert.throws(() => codexQuestionResponse(original, { answer: { decision: "accept" } }), /Review the file changes/);
  assert.equal(codexApprovalReview(original, { data: [] }).fields[0].options.some(option => option.value === "accept"), false);
  const f = fixture(t, request("item/commandExecution/requestApproval", { command: "git status", cwd: "/remote/original", environmentId: "remote-original", additionalPermissions: { network: { enabled: true } }, availableDecisions: ["accept", "acceptForSession", { acceptWithExecpolicyAmendment: ["git"] }, "decline", "cancel"] })); await f.view.load();
  assert.deepEqual([...f.document.querySelectorAll(".question-card input[type=radio]")].map(input => input.value), ["accept", "decline", "cancel"]);
  assert.match(f.document.querySelector(".question-review pre").textContent, /additionalPermissions/);
  assert.match(f.document.querySelector(".question-review pre").textContent, /remote-original/);
});

test("unsupported requests stay visible and ordinary questions never expose policy grants", async t => {
  const f = fixture(t, request("future/method")); await f.view.load();
  assert.match(f.document.querySelector(".question-card").textContent, /local Codex application/);
  assert.equal(f.document.querySelector('.question-card [type="submit"]').disabled, true);
  assert.equal(writes(f).length, 0);
  assert.equal(codexQuestion(request("item/commandExecution/requestApproval", { availableDecisions: ["acceptForSession"] }), threadId).unsupported, true);
});

test("Codex external elicitation requires manual acknowledgement and native openaiForm is supported", async t => {
  const f = fixture(t, request("mcpServer/elicitation/request", { mode: "url", url: "javascript:alert(1)", message: "Original external step" })); await f.view.load();
  assert.equal(f.document.querySelector(".question-external"), null);
  assert.equal(writes(f).length, 0);
  select(f, "true"); submit(f); await until(() => f.resolved.length === 1);
  assert.deepEqual(writes(f)[0].command.params.response, { action: "accept", content: null });
  const form = codexQuestion(request("mcpServer/elicitation/request", { mode: "openaiForm", requestedSchema: { type: "object", properties: { count: { type: "integer", minimum: 1 } }, required: ["count"] } }), threadId);
  assert.equal(form.unsupported, false);
  assert.deepEqual(codexQuestionResponse(form, { answer: { count: 2 } }), { action: "accept", content: { count: 2 } });
});

test("Codex reply resolved elsewhere is reread and never repeated after unknown delivery", async t => {
  const f = fixture(t); await f.view.load();
  f.setTransport(async command => { if (command.method === "bridge/requests/respond") { f.setPending([]); throw new Error("Delivery unknown"); } return f.base(command); });
  select(f, "Original option"); submit(f); await until(() => f.resolved.length === 1);
  assert.equal(writes(f).length, 1);
  assert.equal(f.document.querySelectorAll(".question-card").length, 0);
});

test("a delayed Codex response cannot resolve or populate a different selected service", async t => {
  const f = fixture(t); await f.view.load();
  let release;
  f.setTransport(async command => command.method === "bridge/requests/respond" ? new Promise(resolve => { release = resolve; }) : f.base(command));
  select(f, "Original option"); submit(f); await until(() => Boolean(release));
  f.view.setContext({ ...f.context, version: 2, sessionID: "ses_other", online: false });
  release({ resolved: true, delivery: "sent" }); await flush(); await flush();
  assert.equal(f.resolved.length, 0);
  assert.equal(f.document.querySelectorAll(".question-card").length, 0);
  assert.equal(writes(f).length, 1);
  assert.equal(writes(f)[0].options.deviceID, "device-original");
});
