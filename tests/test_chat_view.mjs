import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { groupConversation, messageModelLabel, renderConversation } from "../server/minicodebridge/static/chat-view.mjs";
import { messageInfo } from "../server/minicodebridge/static/opencode.mjs";
import { getLanguage, setLanguage } from "../server/minicodebridge/static/i18n.mjs";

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

test("assistant response usage shows separate reported counts and provider speed without input/cache inflation", t => {
  const { container } = setup(t);
  const original = {id: "measured", type: "assistant", model: {id: "smallbrain", providerID: "local"},
    time: {created: 1000, firstToken: 2000, streamed: 4000, completed: 15000},
    tokens: {input: 10000, output: 80, reasoning: 20, cache: {read: 50000, write: 0}},
    content: [{type: "text", text: "**Measured answer**"}]};
  const before = JSON.stringify(original);
  renderConversation(container, [record("u", "user", [{type: "text", text: "Continue"}]), messageInfo(original)]);
  const footer = container.querySelector(".chat-metrics");
  assert.equal(container.querySelectorAll(".chat-metrics").length, 1);
  assert.match(footer.textContent, /80 output tokens/);
  assert.match(footer.textContent, /20 reasoning tokens/);
  assert.match(footer.textContent, /50 tokens\/s/);
  assert.match(footer.querySelectorAll(".chat-metric")[2].title, /excludes first-token waiting and tool execution/);
  assert.doesNotMatch(footer.textContent, /10000|50000/);
  assert.equal(JSON.stringify(original), before);
});

test("grouped usage stays compact while each response and fallback timing remain inspectable", t => {
  const { container } = setup(t);
  const messages = [
    messageInfo({id: "new", type: "assistant", tokens: {output: 80, reasoning: 20}, time: {created: 1000, firstToken: 2000, streamed: 4000}, content: [{type: "text", text: "First step"}]}),
    messageInfo({info: {id: "old", role: "assistant", tokens: {output: 160, reasoning: 40}, time: {created: 5000, completed: 15000}}, parts: [{type: "text", text: "Second step"}]}),
  ];
  renderConversation(container, messages);
  const details = container.querySelector(".chat-metrics-steps");
  assert.equal(details.open, false);
  assert.equal(details.querySelector("summary").textContent, "2 model responses");
  assert.match(container.querySelector(".chat-metrics").textContent, /240 output tokens/);
  const rows = [...details.querySelectorAll(".chat-metrics-step")];
  assert.deepEqual(rows.map(row => row.dataset.messageId), ["new", "old"]);
  assert.match(rows[0].textContent, /50 tokens\/s/);
  assert.match(rows[1].textContent, /Avg 20 tokens\/s/);
  assert.match(rows[1].querySelectorAll(".chat-metric")[2].title, /full response duration/);
  details.open = true;
  renderConversation(container, messages);
  assert.equal(container.querySelector(".chat-metrics-steps").open, true);
});

test("unknown and unfinished usage is explicit, and language changes preserve source text and metric disclosure", t => {
  const { container } = setup(t);
  const language = getLanguage();
  t.after(() => setLanguage(language));
  const records = [
    messageInfo({id: "known", type: "assistant", tokens: {output: 1234, reasoning: 10}, time: {created: 1000, firstToken: 2000, streamed: 4000}, content: [{type: "text", text: "Original **English** text\n\n```text\nsource code\n```"}]}),
    messageInfo({id: "unknown", type: "assistant", time: {created: 5000, completed: 7000}, content: [{type: "text", text: "Another reply"}]}),
  ];
  renderConversation(container, records);
  assert.match(container.querySelector(".chat-metrics").textContent, /1,234 reported output tokens/);
  assert.match(container.querySelector(".chat-metrics").textContent, /Usage reported for 1 of 2 responses/);
  container.querySelector(".chat-metrics-steps").open = true;
  setLanguage("de");
  renderConversation(container, records);
  assert.match(container.querySelector(".chat-metrics").textContent, /1\.234 gemeldete Ausgabetokens/);
  assert.match(container.querySelector(".chat-metrics").textContent, /Tokenverbrauch für 1 von 2 Antworten gemeldet/);
  assert.match(container.querySelector(".chat-metrics").textContent, /Tokenverbrauch nicht verfügbar/);
  assert.equal(container.querySelector(".chat-metrics-steps").open, true);
  assert.equal(container.querySelector(".markdown-body strong").textContent, "English");
  assert.equal(container.querySelector(".markdown-copy").textContent, "Kopieren");
  assert.equal(container.querySelector(".chat-copy").getAttribute("aria-label"), "Nachrichtentext kopieren");
  renderConversation(container, [messageInfo({id: "live", type: "assistant", time: {created: 5000}, tokens: {output: 0, reasoning: 0}, content: []})]);
  assert.match(container.querySelector(".chat-metrics").textContent, /Tokenverbrauch noch ausstehend/);
  assert.doesNotMatch(container.querySelector(".chat-metrics").textContent, /0 Ausgabetokens|0 Tokens\/s/);
});

test("a stripped image payload offers an explicit fetch and renders the original attachment", async t => {
  const { container } = setup(t);
  setLanguage("en", { persist: false });
  const part = {
    id: "part_image", type: "tool", name: "generate", state: {
      status: "completed",
      content: [
        { type: "text", text: "Saved the image." },
        { type: "file", uri: "data:image/png;base64,", mime: "image/png", name: "village.png" },
      ],
    },
  };
  const records = [record("msg_image", "assistant", [part])];
  const requested = [];
  renderConversation(container, records, { media: new Map(), loadMedia: async id => { requested.push(id); } });
  const loader = container.querySelector('[data-view-key$=":load-images"]');
  assert.ok(loader, "the reader gets a button instead of an automatic download");
  assert.equal(loader.textContent, "Show images");
  assert.match(container.querySelector(".chat-activity-summary").textContent, /1 tool call · 1 image/, "the collapsed activity announces the attachment");
  loader.click();
  await new Promise(resolve => globalThis.setTimeout(resolve, 0));
  assert.deepEqual(requested, ["msg_image"]);
  assert.equal(loader.disabled, true);
  assert.equal(container.querySelectorAll("img").length, 0);

  renderConversation(container, records, {
    media: new Map([["msg_image", [{ mime: "image/png", name: "village.png", uri: "data:image/png;base64,iVBORw0KGgo=" }]]]),
    loadMedia: async () => { throw new Error("not used"); },
  });
  const image = container.querySelector(".chat-image-content");
  assert.equal(image.tagName, "IMG");
  assert.equal(image.getAttribute("src"), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(image.getAttribute("alt"), "village.png");
  assert.equal(container.querySelector(".chat-image-caption").textContent.includes("village.png"), true);
  assert.equal(container.querySelector('[data-view-key$=":load-images"]'), null, "a loaded image needs no second fetch");
  setLanguage("de", { persist: false });
  renderConversation(container, records, { media: new Map(), loadMedia: async () => {} });
  assert.equal(container.querySelector('[data-view-key$=":load-images"]').textContent, "Bilder anzeigen");
  setLanguage("en", { persist: false });
});

test("a failed image fetch keeps the control usable and explains why", async t => {
  const { container } = setup(t);
  setLanguage("en", { persist: false });
  const part = {
    id: "part_image", type: "tool", name: "read", state: {
      status: "completed", content: [{ type: "file", uri: "data:image/jpeg;base64,", mime: "image/jpeg", name: "photo.jpg" }],
    },
  };
  renderConversation(container, [record("msg_image", "assistant", [part])], {
    media: new Map(),
    loadMedia: async () => { throw new Error("Update this computer's MiniCodeBridge connector to show images."); },
  });
  const loader = container.querySelector('[data-view-key$=":load-images"]');
  loader.click();
  await new Promise(resolve => globalThis.setTimeout(resolve, 0));
  assert.equal(loader.disabled, false);
  assert.equal(loader.textContent, "Show images");
  assert.match(container.querySelector(".chat-image-error").textContent, /Update this computer/);
  assert.equal(container.querySelectorAll("img").length, 0);
});

test("ordinary tool text that only mentions a data URI never offers a download", t => {
  const { container } = setup(t);
  const part = {
    id: "part_docs", type: "tool", name: "grep", state: {
      status: "completed", content: [{ type: "text", text: 'The field looks like "data:image/png;base64,<payload>" in JSON.' }],
    },
  };
  renderConversation(container, [record("msg_docs", "assistant", [part])], { media: new Map(), loadMedia: async () => {} });
  assert.equal(container.querySelector('[data-view-key$=":load-images"]'), null);
});
