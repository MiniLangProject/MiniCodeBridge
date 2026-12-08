import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { activeQuestionFields, pendingQuestions, questionAnswers, questionDetail, questionInfo, questionOperation, supportsQuestions } from "../server/minicodebridge/static/question-data.mjs";
import { createQuestionsView } from "../server/minicodebridge/static/questions-view.mjs";
import { setLanguage } from "../server/minicodebridge/static/i18n.mjs";

const template = await readFile(new URL("../server/minicodebridge/templates/index.html", import.meta.url), "utf8");
const modern = (extra = {}) => ({ id: "frm_original", sessionID: "ses_original", title: "Create the original public repository?", fields: [
  { key: "target", type: "string", title: "Repository", required: true, options: [
    { value: "repo_yes", label: "Yes, original repository (Recommended)", description: "Create the repository and push the current source." },
    { value: "repo_no", label: "No, another repository" },
  ], custom: true },
], ...extra });
const legacy = (extra = {}) => ({ id: "que_original", sessionID: "ses_original", questions: [
  { header: "Repository", question: "Create the original public repository?", options: [{ label: "Yes (Recommended)", description: "Original target" }, { label: "No", description: "Another target" }] },
], ...extra });
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) { for (let attempt = 0; attempt < 30 && !predicate(); attempt++) await flush(); assert.ok(predicate(), "asynchronous action completed"); }

function setup(t, version = 2, provided) {
  const dom = new JSDOM(template, { url: "https://bridge.example.test", pretendToBeVisual: true });
  const document = dom.window.document, requests = [], changes = [], resolved = [], confirmations = [];
  let snapshot = provided || (version === 2 ? modern() : legacy()), state = "pending", transport;
  const baseTransport = async command => {
    const path = new URL("https://fixture" + command.path);
    if (path.pathname === "/api/form") return { location: { directory: "/fixture" }, data: [] };
    if (command.method === "GET" && path.pathname === "/api/session/ses_original/form") return { data: state === "pending" ? [snapshot] : [] };
    if (command.method === "GET" && path.pathname === "/api/session/ses_original/form/frm_original") return { data: { ...snapshot, state: state === "pending" ? { status: "pending" } : { status: state, ...(state === "answered" ? { answer: { target: "repo_yes" } } : {}) } } };
    if (command.method === "GET" && path.pathname === "/question") return state === "pending" ? [snapshot] : [];
    if (command.method === "POST" || command.method === "DELETE") {
      state = command.method === "DELETE" || path.pathname.endsWith("/reject") ? "cancelled" : "answered";
      return version === 1 ? true : "";
    }
    throw Object.assign(new Error("Unexpected request: " + command.path), { status: 404 });
  };
  transport = baseTransport;
  const view = createQuestionsView({ document,
    relay: async (command, options) => { requests.push({ ...command, deviceID: options.deviceID }); return transport(command, options); },
    confirm: async (...args) => { confirmations.push(args); return true; },
    onChange: value => changes.push(value), onResolved: value => resolved.push(value),
  });
  const context = { deviceID: "device_original", online: true, connectorVersion: "0.1.6", version, sessionID: "ses_original", directory: "/fixture", sessions: [{ id: "ses_original", directory: "/fixture" }] };
  view.setContext(context); view.setActive(true);
  t.after(() => { view.destroy(); setLanguage("en", { persist: false, document }); dom.window.close(); });
  return { dom, document, view, requests, context, resolved, changes, confirmations, baseTransport,
    setSnapshot(value) { snapshot = value; }, setState(value) { state = value; }, setTransport(value) { transport = value; } };
}

const postRequests = fixture => fixture.requests.filter(request => request.method !== "GET");
function submit(fixture, card = fixture.document.querySelector(".question-card")) {
  card.dispatchEvent(new fixture.dom.window.Event("submit", { bubbles: true, cancelable: true }));
}
function change(fixture, input, value) {
  if (input.type === "checkbox" || input.type === "radio") input.checked = value;
  else input.value = value;
  input.dispatchEvent(new fixture.dom.window.Event(input.tagName === "TEXTAREA" || input.type === "number" ? "input" : "change", { bubbles: true }));
}

test("question adapter preserves original option values, legacy labels/order, exact IDs and directory scopes", () => {
  assert.equal(supportsQuestions("0.1.5"), false); assert.equal(supportsQuestions("0.1.6"), true); assert.equal(supportsQuestions("0.1.6-rc1"), false);
  const form = questionInfo(2, modern());
  assert.deepEqual(questionAnswers(form, { target: "repo_yes" }), { answer: Object.assign(Object.create(null), { target: "repo_yes" }) });
  assert.equal(questionOperation(2, "reply", { sessionID: form.sessionID, questionID: form.id, body: questionAnswers(form, { target: "repo_yes" }) }).path, "/api/session/ses_original/form/frm_original/reply");
  const old = questionInfo(1, legacy({ id: "queWithoutUnderscore", questions: [legacy().questions[0], { header: "Platforms", question: "Which platforms?", multiple: true, custom: false, options: [{ label: "Linux", description: "" }, { label: "Windows", description: "" }] }] }));
  assert.deepEqual(questionAnswers(old, { 0: "My own target", 1: ["Linux", "Windows"] }), { answers: [["My own target"], ["Linux", "Windows"]] });
  const command = questionOperation(1, "reply", { sessionID: old.sessionID, questionID: old.id, directory: "C:\\Work & notes", body: { answers: [["No"]] } });
  assert.equal(new URL("https://fixture" + command.path).searchParams.get("directory"), "C:\\Work & notes");
  assert.equal(questionOperation(1, "cancel", { sessionID: old.sessionID, questionID: old.id }).body, null);
  assert.throws(() => questionInfo(2, modern({ sessionID: "global" })), /unsupported/);
  assert.throws(() => pendingQuestions(2, { data: [modern()] }, ["ses_other"]), /different conversation/);
  assert.throws(() => questionOperation(2, "reply", { sessionID: "ses_original", questionID: "frm_a/../b" }), /unsupported/);
});

test("typed answers enforce required, exact options, conditional omission and safe explicit external acknowledgement", () => {
  const item = questionInfo(2, modern({ fields: [
    { key: "enabled", type: "boolean", required: true },
    { key: "count", type: "integer", minimum: 1, maximum: 3, required: true, when: [{ key: "enabled", op: "eq", value: true }] },
    { key: "choices", type: "multiselect", options: [{ value: "x", label: "X" }], maxItems: 1 },
    { key: "external", type: "external", url: "https://example.test/confirm" },
  ] }));
  assert.deepEqual(activeQuestionFields(item, { count: 2 }).map(field => field.key), ["enabled", "choices", "external"]);
  assert.deepEqual(Object.keys(questionAnswers(item, { enabled: false, count: 999, external: true }).answer), ["enabled", "external"]);
  assert.throws(() => questionAnswers(item, { enabled: true, count: 1.5, external: true }), /valid number/);
  assert.throws(() => questionAnswers(item, { enabled: true, count: 4, external: true }), /maximum/);
  assert.throws(() => questionAnswers(item, { enabled: false, external: false }), /explicitly/);
  assert.throws(() => questionAnswers(item, { enabled: false, external: true, choices: ["other"] }), /offered/);
  const proto = questionInfo(2, modern({ fields: [{ key: "__proto__", type: "string" }, { key: "visible", type: "string", when: [{ key: "__proto__", op: "neq", value: "hide" }] }] }));
  assert.equal(activeQuestionFields(proto, {}).length, 1, "an unanswered neq reference does not activate a field");
  const draft = Object.create(null); draft.__proto__ = "show"; draft.visible = "safe";
  assert.deepEqual(JSON.parse(JSON.stringify(questionAnswers(proto, draft))), { answer: { ["__proto__"]: "show", visible: "safe" } });
  assert.throws(() => questionDetail({ data: { ...modern(), state: { status: "pending" } } }, "ses_other", "frm_original"), /different conversation/);
  assert.equal(questionDetail({ data: { ...modern(), state: { status: "cancelled" } } }, "ses_original", "frm_original").pending, false);
});

test("native choices remain unselected and one explicit answer sends its original value to its original request", async t => {
  const f = setup(t); await f.view.load();
  assert.equal(f.document.getElementById("questions-status").hidden, false);
  assert.equal(f.document.querySelectorAll('input[type="radio"]:checked').length, 0);
  assert.equal(postRequests(f).length, 0);
  assert.equal(f.view.waiting(), true);
  change(f, f.document.querySelector('input[value="repo_yes"]'), true);
  submit(f); await until(() => f.resolved.length === 1);
  assert.equal(postRequests(f).length, 1);
  assert.equal(postRequests(f)[0].path, "/api/session/ses_original/form/frm_original/reply");
  assert.deepEqual(JSON.parse(postRequests(f)[0].body), { answer: { target: "repo_yes" } });
  assert.equal(postRequests(f)[0].deviceID, "device_original");
  assert.equal(f.view.waiting(), false);
});

test("multiple legacy questions preserve custom text and selections across refresh and language changes", async t => {
  const data = legacy({ questions: [legacy().questions[0], { header: "Platforms", question: "Select platforms", multiple: true, options: [{ label: "Linux", description: "Linux systems" }, { label: "Windows", description: "Windows systems" }] }] });
  const f = setup(t, 1, data); await f.view.load();
  const fields = f.document.querySelectorAll(".question-field");
  change(f, fields[0].querySelector('input[value="__custom"]'), true);
  change(f, fields[0].querySelector("textarea"), "A different original target\nwith context");
  change(f, fields[1].querySelector('input[value="Linux"]'), true);
  change(f, fields[1].querySelector('input[value="Windows"]'), true);
  const custom = fields[0].querySelector("textarea"); custom.focus(); custom.setSelectionRange(3, 5);
  await f.view.load();
  assert.equal(f.document.activeElement, custom, "unchanged snapshots retain the existing editor");
  setLanguage("de", { persist: false, document: f.document });
  assert.equal(f.document.querySelector("textarea").value, "A different original target\nwith context");
  assert.equal(f.document.activeElement.selectionStart, 3);
  submit(f); await until(() => f.resolved.length === 1);
  assert.deepEqual(JSON.parse(postRequests(f)[0].body), { answers: [["A different original target\nwith context"], ["Linux", "Windows"]] });
  assert.equal(postRequests(f).length, 1);
});

test("questions resolved elsewhere are reread before submission and never answered twice", async t => {
  const f = setup(t); await f.view.load();
  change(f, f.document.querySelector('input[value="repo_no"]'), true);
  f.setState("answered"); submit(f);
  await until(() => !f.view.waiting());
  assert.equal(postRequests(f).length, 0);
  assert.match(f.document.getElementById("questions-notice").textContent, /already answered or cancelled/);
});

test("uncertain replies reconcile with reads only and preserve the original answer for explicit retry", async t => {
  const f = setup(t); await f.view.load();
  f.setTransport(async command => {
    if (command.method === "POST") throw Object.assign(new Error("Connection lost"), { status: 504 });
    return f.baseTransport(command);
  });
  change(f, f.document.querySelector('input[value="repo_yes"]'), true);
  submit(f); await until(() => f.document.querySelector('button[type="submit"]') && !f.document.querySelector('.question-actions button[type="submit"]').disabled && postRequests(f).length === 1);
  assert.equal(postRequests(f).length, 1);
  assert.match(f.document.querySelector('.question-actions button[type="submit"]').textContent, /again/);
  assert.equal(f.document.querySelector('input[value="repo_yes"]').checked, true);
  await f.view.load();
  assert.equal(postRequests(f).length, 1, "polling cannot replay an ambiguous mutation");
});

test("cancellation is explicit, confirmed and targets the original question", async t => {
  for (const version of [1, 2]) {
    const f = setup(t, version); await f.view.load();
    f.document.querySelector('[data-question-control="cancel"]').click();
    await until(() => f.resolved.length === 1);
    assert.equal(f.confirmations.length, 1);
    assert.equal(postRequests(f).length, 1);
    assert.equal(postRequests(f)[0].method, version === 1 ? "POST" : "DELETE");
    assert.equal(postRequests(f)[0].body, null);
    assert.equal(f.view.waiting(), false);
  }
});

test("location questions require verified ancestry and replies retain the child session ID", async t => {
  const f = setup(t); await f.view.load();
  const child = modern({ id: "frm_child", sessionID: "ses_child", title: "Child question" });
  f.setTransport(async command => {
    const path = new URL("https://fixture" + command.path).pathname;
    if (path === "/api/session/ses_original/form") return { data: [] };
    if (path === "/api/form") return { location: { directory: "/fixture" }, data: [child, { ...modern(), sessionID: "global", fields: [] }, { ...modern(), id: "frm_other", sessionID: "ses_other", fields: [{ type: "future-type" }] }] };
    if (path === "/api/session/ses_child") return { data: { id: "ses_child", parentID: "ses_original", directory: "/fixture" } };
    if (path === "/api/session/ses_other") return { data: { id: "ses_other", title: "Another conversation", directory: "/fixture" } };
    if (path === "/api/session/ses_child/form/frm_child") return { data: { ...child, state: { status: "pending" } } };
    if (command.method === "POST") return "";
    return f.baseTransport(command);
  });
  await f.view.load();
  assert.equal(f.document.querySelectorAll(".question-card").length, 1);
  assert.equal(f.document.querySelector(".question-card").dataset.questionId, "ses_child:frm_child");
  change(f, f.document.querySelector('input[value="repo_yes"]'), true); submit(f);
  await until(() => f.resolved.length === 1);
  assert.equal(postRequests(f)[0].path, "/api/session/ses_child/form/frm_child/reply");
});

test("external steps never load their URL or submit an acknowledgement automatically", async t => {
  const f = setup(t, 2, modern({ fields: [{ key: "confirm", type: "external", title: "Complete verification", url: "javascript:alert(document.cookie)" }] }));
  await f.view.load();
  assert.equal(f.document.querySelector(".question-external"), null);
  assert.equal(f.document.querySelector('.question-card input[type="checkbox"]').checked, false);
  submit(f); await flush();
  assert.equal(postRequests(f).length, 0);
  change(f, f.document.querySelector('.question-card input[type="checkbox"]'), true); submit(f);
  await until(() => f.resolved.length === 1);
  assert.deepEqual(JSON.parse(postRequests(f)[0].body), { answer: { confirm: true } });
});

test("late reads and writes cannot place a question or answer on a newly selected computer/session", async t => {
  const f = setup(t); await f.view.load();
  let release;
  f.setTransport(async command => command.method === "POST" ? new Promise(resolve => { release = resolve; }) : f.baseTransport(command));
  change(f, f.document.querySelector('input[value="repo_yes"]'), true); submit(f);
  await until(() => Boolean(release));
  f.view.setContext({ ...f.context, deviceID: "device_other", sessionID: "ses_other", online: false });
  release(""); await flush(); await flush();
  assert.equal(f.document.querySelectorAll(".question-card").length, 0);
  assert.equal(f.resolved.length, 0);
  assert.equal(postRequests(f).length, 1);
  assert.equal(postRequests(f)[0].deviceID, "device_original");
});
