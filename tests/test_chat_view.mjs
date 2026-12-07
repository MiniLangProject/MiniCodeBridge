import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { groupConversation, messageModelLabel, renderConversation } from "../server/minicodebridge/static/chat-view.mjs";
import { messageInfo } from "../server/minicodebridge/static/opencode.mjs";

function record(id, role, parts = [], extra = {}) {
  return { id, role, time: 1780000000000, parts, source: { id, type: role }, ...extra };
}

function setup(t) {
  const dom = new JSDOM("<!doctype html><main id='chat'></main>", { url: "https://bridge.example.test/" });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
  t.after(() => {
    dom.window.close();
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else delete globalThis.document;
  });
  return { dom, container: dom.window.document.getElementById("chat") };
}

test("adjacent assistant steps and events share a turn without changing source IDs or order", () => {
  const records = [
    record("user-1", "user"), record("assistant-1", "assistant"), record("assistant-2", "assistant"),
    record("idle-1", "idle"), record("user-2", "user"), record("assistant-3", "assistant"),
  ];
  const before = JSON.stringify(records);
  const groups = groupConversation(records);
  assert.deepEqual(groups.map(group => group.records.map(item => item.id)), [
    ["user-1"], ["assistant-1", "assistant-2", "idle-1"], ["user-2"], ["assistant-3"],
  ]);
  assert.equal(JSON.stringify(records), before);
  assert.strictEqual(groups[1].records[0], records[1]);
});

test("explicit assistant parent changes prevent merging distinct turns on paginated history", () => {
  const records = [
    record("a", "assistant", [], { source: { info: { parentID: "u1" } } }),
    record("b", "assistant", [], { source: { info: { parentID: "u2" } } }),
  ];
  assert.equal(groupConversation(records).length, 2);
});

test("Markdown stays visible while adjacent tool/reasoning events collapse into compact activity", t => {
  const { container } = setup(t);
  const records = [
    record("u", "user", [{ type: "text", text: "Please **continue**." }]),
    record("a1", "assistant", [{ type: "tool", name: "shell", state: { status: "completed", input: { command: "build" }, content: [{ type: "text", text: "Done" }] } }]),
    record("a2", "assistant", [{ type: "reasoning", text: "## Plan\nInspect the result." }]),
    record("a3", "assistant", [{ type: "text", text: "## Current status\n\n- **Complete**\n- `build` succeeded" }]),
    record("idle", "idle"),
  ];
  renderConversation(container, records);
  assert.equal(container.querySelectorAll(".chat-turn-assistant").length, 1);
  assert.equal(container.querySelectorAll(".chat-turn-user").length, 1);
  assert.equal(container.querySelectorAll(".chat-activity").length, 2);
  assert.equal(container.querySelector(".chat-activity").open, false);
  assert.match(container.querySelector(".chat-activity-summary").textContent, /1 tool call · 1 reasoning note/);
  assert.equal(container.querySelector(".chat-turn-assistant > .chat-turn-content > .chat-turn-body > .markdown-body h2").textContent, "Current status");
  assert.equal(container.querySelector(".chat-turn-user strong").textContent, "continue");
  assert.deepEqual([...new Set([...container.querySelectorAll("[data-message-id]")].map(element => element.dataset.messageId))], records.map(item => item.id));
  const allText = container.textContent;
  assert.match(allText, /Done/);
  assert.match(allText, /Idle/);
});

test("running and failed operations remain visible and raw tool data cannot inject HTML", t => {
  const { container } = setup(t);
  renderConversation(container, [record("a", "assistant", [
    { type: "tool", name: "shell", state: { status: "running", input: "<img src=x onerror=alert(1)>" } },
    { type: "tool", name: "write", state: { status: "error", error: "Cannot write <script>alert(1)</script>" } },
    { type: "reasoning", text: "<svg onload=alert(1)>" },
  ])]);
  assert.equal(container.querySelector(".running").textContent, "1 running");
  assert.equal(container.querySelector(".failed").textContent, "1 failed");
  assert.match(container.querySelector(".chat-activity-error").textContent, /Cannot write/);
  assert.equal(container.querySelector("script, svg, img, [onerror], [onload]"), null);
  assert.match(container.textContent, /<img src=x onerror=alert\(1\)>/);
});

test("v1 and v2 assistant errors remain visible alongside partial Markdown without altering source records", t => {
  const { container } = setup(t);
  const sources = [
    { info: { id: "v1-failed", role: "assistant", error: { name: "APIError", data: { message: "Provider refused <img src=x onerror=alert(1)>" } } }, parts: [{ type: "text", text: "**Partial answer**" }] },
    { id: "v2-failed", type: "assistant", error: { type: "APIError", message: "Provider refused <svg onload=alert(1)>" }, content: [{ type: "text", text: "**Partial answer**" }] },
  ];
  for (const source of sources) {
    const records = [messageInfo(source)];
    const before = JSON.stringify(records);
    renderConversation(container, records);
    assert.equal(container.querySelector(".markdown-body strong").textContent, "Partial answer");
    assert.equal(container.querySelector(".chat-activity").open, false);
    assert.match(container.querySelector(".chat-activity-summary").textContent, /1 response error/);
    assert.equal(container.querySelector(".failed").textContent, "1 failed");
    const preview = container.querySelector(".chat-activity-error");
    assert.match(preview.textContent, /Provider refused </);
    assert.equal(preview.closest("details"), null);
    assert.match(container.querySelector(".chat-detail-code").textContent, /Provider refused </);
    assert.equal(container.querySelector("img, svg, script, [onerror], [onload]"), null);
    assert.deepEqual([...new Set([...container.querySelectorAll("[data-message-id]")].map(element => element.dataset.messageId))], [records[0].id]);
    assert.equal(JSON.stringify(records), before);
  }
});

test("scheduled assistant retries expose attempt and error while preserving partial text and recover on a later poll", t => {
  const { container } = setup(t);
  const source = {
    id: "v2-retry", type: "assistant", content: [{ type: "text", text: "Working on **your answer**." }],
    retry: { attempt: 2, at: 1780000000500, error: { type: "APIError", message: "Rate limited <script>alert(1)</script>", status: 429 } },
  };
  const records = [messageInfo(source)];
  const before = JSON.stringify(records);
  renderConversation(container, records);
  assert.equal(container.querySelector(".markdown-body strong").textContent, "your answer");
  assert.match(container.querySelector(".chat-activity-summary").textContent, /1 scheduled retry/);
  assert.equal(container.querySelector(".chat-activity-status.running").textContent, "1 retrying");
  assert.equal(container.querySelector(".failed"), null);
  assert.match(container.querySelector(".chat-activity-error").textContent, /Retry 2 scheduled: Rate limited </);
  assert.match(container.querySelector(".chat-detail-summary").textContent, /Attempt 2/);
  assert.match(container.querySelector(".chat-detail-code").textContent, /1780000000500/);
  assert.equal(container.querySelector("script"), null);
  assert.equal(JSON.stringify(records), before);
  renderConversation(container, [messageInfo({ ...source, retry: undefined, content: [{ type: "text", text: "**Completed answer**" }] })]);
  assert.equal(container.querySelector(".markdown-body strong").textContent, "Completed answer");
  assert.equal(container.querySelector(".chat-activity-status"), null);
});

test("assistant errors without text have an inspectable error and visible status instead of a generic empty record", t => {
  const { container } = setup(t);
  renderConversation(container, [messageInfo({ id: "v2-empty-error", type: "assistant", content: [], error: { type: "ConnectionError", message: "Provider unavailable" } })]);
  assert.equal(container.querySelectorAll(".chat-detail").length, 1);
  assert.equal(container.querySelector(".failed").textContent, "1 failed");
  assert.match(container.querySelector(".chat-activity-error").textContent, /Provider unavailable/);
  assert.doesNotMatch(container.textContent, /Response record/);
});

test("polling preserves nested disclosure choices, focused summary and scroll inside output", t => {
  const { dom, container } = setup(t);
  const records = [record("a", "assistant", [{ id: "tool-a", type: "tool", name: "shell", state: { status: "running", input: "command" } }])];
  renderConversation(container, records);
  container.querySelector(".chat-activity").open = true;
  container.querySelector(".chat-detail").open = true;
  const summary = container.querySelector(".chat-detail-summary");
  summary.focus();
  container.querySelector("pre").scrollLeft = 120;
  records[0].parts[0].state.status = "completed";
  records[0].parts[0].state.output = "Finished";
  renderConversation(container, records);
  assert.equal(container.querySelector(".chat-activity").open, true);
  assert.equal(container.querySelector(".chat-detail").open, true);
  assert.equal(dom.window.document.activeElement, container.querySelector(".chat-detail-summary"));
  assert.equal(container.querySelector("pre").scrollLeft, 120);
  assert.equal(container.querySelector(".running"), null);
  assert.match(container.textContent, /Finished/);
  container.querySelector(".chat-activity").open = false;
  renderConversation(container, records);
  assert.equal(container.querySelector(".chat-activity").open, false);
});

test("code-copy focus survives a poll without changing the enclosing message ID", t => {
  const { dom, container } = setup(t);
  const records = [record("a", "assistant", [{ id: "text", type: "text", text: "```js\nconst ready = true;\n```" }])];
  renderConversation(container, records);
  container.querySelector(".markdown-copy").focus();
  renderConversation(container, records);
  assert.equal(dom.window.document.activeElement, container.querySelector(".markdown-copy"));
  assert.equal(container.querySelector(".markdown-body").dataset.messageId, "a");
});

test("model names work with both original assistant metadata shapes and are rendered as text", t => {
  const { container } = setup(t);
  const legacy = record("v1", "assistant", [{ type: "text", text: "Reply" }], { source: { info: { providerID: "local", modelID: "smallbrain" } } });
  const modern = record("v2", "assistant", [{ type: "text", text: "Reply" }], { source: { model: { providerID: "local", id: "<img onerror=alert(1)>" } } });
  assert.equal(messageModelLabel(legacy), "local / smallbrain");
  assert.equal(messageModelLabel(modern), "local / <img onerror=alert(1)>");
  renderConversation(container, [legacy, modern]);
  assert.match(container.querySelector(".chat-model").textContent, /smallbrain/);
  assert.equal(container.querySelector("img"), null);
});

test("copy response copies the original visible Markdown without reasoning or tool records", async t => {
  const { dom, container } = setup(t);
  let copied = null;
  Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async text => { copied = text; } } });
  renderConversation(container, [record("a", "assistant", [
    { type: "reasoning", text: "Private reasoning record" },
    { type: "text", text: "## Report\n\n**Complete**" },
    { type: "tool", name: "shell", state: { status: "completed", output: "Tool details" } },
    { type: "text", text: "Final note." },
  ])]);
  container.querySelector(".chat-copy").click();
  await Promise.resolve();
  assert.equal(copied, "## Report\n\n**Complete**\n\nFinal note.");
  assert.equal(container.querySelector(".chat-copy").textContent, "Copied");
});

test("standalone events and unrecognized records remain inspectable without assistant placeholders", t => {
  const { container } = setup(t);
  renderConversation(container, [record("idle", "idle"), record("unknown", "event", [{ type: "future-part", field: "retained" }], { time: Infinity })]);
  assert.equal(container.querySelectorAll(".chat-turn-event").length, 1);
  assert.equal(container.querySelector(".chat-avatar"), null);
  assert.match(container.textContent, /retained/);
  assert.match(container.textContent, /Idle/);
  assert.doesNotMatch(container.textContent, /No text has been recorded/);
  renderConversation(container, []);
  assert.match(container.textContent, /conversation is empty/);
});
