import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { renderConversation } from "../server/minicodebridge/static/chat-view.mjs";
import { messageInfo } from "../server/minicodebridge/static/opencode.mjs";
import { getLanguage, setLanguage, t as translate } from "../server/minicodebridge/static/i18n.mjs";

// Invented records only: the source export used for diagnosis is private.
const command = 'pwsh -NoProfile -File "C:\\demo project\\verify.ps1"';
const output = "== compile examples ==\nimport sample.canvas as canvas\n^\n==== SUMMARY ====\n" +
  ["alpha", "beta", "gamma", "delta", "epsilon"].map(name => "demo_" + name + " COMPILE_FAIL").join("\n");

function fixture({ exit = 0, truncated = false, log = output } = {}) {
  return [
    messageInfo({ id: "launch", type: "assistant", content: [{ id: "tool-launch", type: "tool", name: "shell", state: {
      status: "completed", input: { command, workdir: "C:\\demo project" },
      content: [{ type: "text", text: "Started in background." }],
      metadata: { shellID: "job-demo", status: "running" },
    } }] }),
    messageInfo({ id: "result", type: "synthetic", text: `<background-result kind="shell" id="job-demo" state="completed" command="${command}">\n${log}\n</background-result>`,
      metadata: { source: "shell", shellID: "job-demo", jobID: "job-demo", state: "completed", exit, truncated } }),
  ];
}

function setup(testContext) {
  const dom = new JSDOM("<!doctype html><main id='chat'></main>", { url: "https://bridge.example.test/" });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  const language = getLanguage();
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
  setLanguage("en", { persist: false });
  testContext.after(() => {
    setLanguage(language, { persist: false });
    dom.window.close();
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else delete globalThis.document;
  });
  return { dom, container: dom.window.document.getElementById("chat") };
}

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

test("finished background process with exit zero still exposes its five reported compilation failures", testContext => {
  const { container } = setup(testContext);
  const records = freeze(fixture());
  const before = JSON.stringify(records);
  renderConversation(container, records);
  const card = container.querySelector(".chat-background");
  assert.equal(card.open, false);
  assert.equal(card.dataset.messageId, "result");
  const summary = card.querySelector(":scope > summary");
  assert.match(summary.textContent, /Process finished/);
  assert.match(summary.textContent, /Exit code 0/);
  assert.match(summary.textContent, /5 compilations reported as failed/);
  assert.equal(card.querySelectorAll(".chat-result-table tbody tr").length, 5);
  assert.equal(card.querySelectorAll(".chat-result-failed").length, 5);
  assert.doesNotMatch(summary.textContent, /5 failed tool|succeeded|successful/i);
  assert.equal(card.querySelector(".chat-background-log").open, false);
  assert.equal(card.querySelector(".chat-background-log .tool-log code").textContent, output);
  assert.match(card.querySelector(".chat-background-content > .tool-raw").textContent, /<background-result/);
  assert.equal(JSON.stringify(records), before);
});

test("a historical background launch is not an indefinitely running tool, and its result is reachable", testContext => {
  const { dom, container } = setup(testContext);
  renderConversation(container, fixture());
  assert.equal(container.querySelector(".chat-activity-status.running"), null);
  const launch = container.querySelector(".chat-detail");
  assert.match(launch.querySelector("summary").textContent, /Background result received/);
  const link = [...launch.querySelectorAll("button")].find(button => button.textContent === "Show result");
  assert.ok(link);
  link.click();
  assert.equal(container.querySelector(".chat-background").open, true);
  assert.equal(dom.window.document.activeElement, container.querySelector(".chat-background > summary"));
  renderConversation(container, fixture().slice(0, 1));
  assert.match(container.querySelector(".chat-detail").textContent, /completion result is not loaded/);
  assert.equal(container.querySelector(".chat-activity-status.running"), null);
});

test("unpaired or mismatched background wrappers retain complete literal text without invented results", testContext => {
  const { container } = setup(testContext);
  for (const records of [fixture().slice(1), (() => {
    const records = fixture();
    records[1].source.text = records[1].source.text.replace('command="pwsh', 'command="changed');
    return records;
  })()]) {
    const original = records.at(-1).source.text;
    renderConversation(container, records);
    const card = container.querySelector(".chat-background");
    assert.ok(card);
    assert.equal(card.querySelector(".chat-result-table"), null);
    assert.match(card.textContent, /could not be split reliably/);
    assert.equal(card.querySelector(".tool-log code").textContent, original);
  }
});

test("envelopes quoted in ordinary messages keep their original role and cannot create execution cards", testContext => {
  const { container } = setup(testContext);
  const text = fixture()[1].source.text;
  renderConversation(container, ["user", "assistant"].map(type => messageInfo({ id: type, type, content: [{ type: "text", text }] })));
  assert.equal(container.querySelector(".chat-background, .chat-result-table, background-result"), null);
  assert.equal(container.querySelectorAll(".chat-turn").length, 2);
  assert.match(container.textContent, /<background-result/);
  assert.equal(container.querySelectorAll(".markdown-body").length, 2);
});

test("nonzero exit and upstream truncation remain visible with collapsed background output", testContext => {
  const { container } = setup(testContext);
  renderConversation(container, fixture({ exit: 3221225781, truncated: true, log: "A partial log\n" }));
  const card = container.querySelector(".chat-background");
  assert.equal(card.open, false);
  assert.match(card.querySelector("summary").textContent, /Exit code 3221225781/);
  assert.match(card.querySelector("summary").textContent, /Output truncated by OpenCode/);
  assert.ok(card.classList.contains("has-warning"));
  assert.match(card.querySelector(".chat-background-log > summary").textContent, /Available output/);
  assert.match(card.textContent, /Only the available output is shown/);
});

test("literal terminal output cannot execute markup, load images or turn paths into links", testContext => {
  const { container } = setup(testContext);
  const log = '<img src="https://bad.example.test/collect" onerror="alert(1)">\n<script>alert(1)</script>\nhttps://bad.example.test/\n  ^';
  renderConversation(container, fixture({ log }));
  assert.equal(container.querySelector("script, img, iframe, svg, a, [onerror]"), null);
  assert.equal(container.querySelector(".chat-background-log code").textContent, log);
});

test("out-of-range native timestamps do not prevent the conversation from rendering", testContext => {
  const { container } = setup(testContext);
  const records = fixture();
  for (const record of records) record.time = 1e20;
  renderConversation(container, records);
  assert.ok(container.querySelector(".chat-background"));
  assert.equal(container.querySelector("time"), null);
  assert.match(container.textContent, /5 compilations reported as failed/);
});

test("native context and explicit automation are compact and inspectable without relabelling ordinary users", testContext => {
  const { container } = setup(testContext);
  const sources = [
    { id: "context", type: "system", text: "## Project context\nKeep this source." },
    { id: "compact", type: "compaction", status: "completed", summary: "## Earlier work\nPreserved context." },
    { id: "idle", type: "idle", outcome: "succeeded" },
    { id: "automatic", type: "user", content: [{ type: "text", text: "Inspect the **demo** results." }], metadata: { automation: { id: "task-demo", name: "Example inspection", run: 2, dueAt: 1780000000000, late: true } } },
    { id: "ordinary", type: "user", content: [{ type: "text", text: "Ordinary message" }] },
  ];
  const records = freeze(sources.map(messageInfo));
  const before = JSON.stringify(sources);
  renderConversation(container, records);
  assert.equal(container.querySelector(".chat-context-activity").open, false);
  assert.equal(container.querySelectorAll(".chat-context-detail").length, 3);
  assert.match(container.textContent, /Context summarized/);
  assert.match(container.textContent, /Run finished/);
  assert.equal(container.querySelectorAll(".chat-context-text h2").length, 2);
  const automatic = container.querySelector(".chat-turn-automation");
  assert.match(automatic.querySelector(".chat-turn-meta").textContent, /Automated task.*Example inspection/);
  assert.match(automatic.querySelector(".chat-automation-meta").textContent, /Run 2.*Scheduled for.*Started late/);
  assert.equal(automatic.querySelector(".chat-automation-instructions").open, false);
  assert.equal(automatic.querySelector("strong").textContent, "demo");
  assert.equal(container.querySelector('[data-turn-id="ordinary"] .chat-turn-role').textContent, "You");
  assert.deepEqual([...new Set([...container.querySelectorAll("[data-message-id]")].map(element => element.dataset.messageId))], sources.map(source => source.id));
  assert.equal(JSON.stringify(sources), before);
});

test("tool warnings distinguish completed invocation, exit values and reported test outcomes", testContext => {
  const { container } = setup(testContext);
  const source = { id: "tool-results", type: "assistant", content: [
    { id: "run", type: "tool", name: "shell", state: { status: "completed", content: [{ type: "text", text: output }], metadata: { exit: 7 } } },
    { id: "read", type: "tool", name: "read", state: { status: "completed", content: [{ type: "text", text: output }] } },
  ] };
  renderConversation(container, [messageInfo(source)]);
  assert.equal(container.querySelector(".chat-activity").open, false);
  assert.equal(container.querySelector(".chat-activity-status.failed"), null);
  assert.match(container.querySelector(".chat-activity-status.warning").textContent, /1 with warnings/);
  const warning = container.querySelector(".chat-activity-warning");
  assert.equal(warning.closest("details"), null);
  assert.match(warning.textContent, /Exit code 7.*5 compilations reported as failed/);
  assert.equal(container.querySelectorAll(".chat-result-table").length, 1, "file content containing sample logs is not a reported test result");
});

test("polling and language switches retain nested output, raw views, wrap state, scroll and focused control", testContext => {
  const { dom, container } = setup(testContext);
  const records = fixture();
  renderConversation(container, records);
  const card = container.querySelector(".chat-background"); card.open = true;
  card.querySelector(".chat-background-log").open = true;
  card.querySelector(".chat-background-content > .tool-raw").open = true;
  const block = card.querySelector(".chat-background-content > .code-block");
  const wrap = block.querySelector("[data-code-wrap]"); wrap.click(); wrap.focus();
  block.querySelector("pre").scrollTop = 67;
  const oldKey = block.dataset.viewKey;
  setLanguage("de", { persist: false });
  renderConversation(container, records);
  const updated = [...container.querySelectorAll("[data-code-block]")].find(element => element.dataset.viewKey === oldKey);
  assert.equal(container.querySelector(".chat-background").open, true);
  assert.equal(container.querySelector(".chat-background-log").open, true);
  assert.equal(container.querySelector(".chat-background-content > .tool-raw").open, true);
  assert.equal(updated.querySelector("[data-code-wrap]").getAttribute("aria-pressed"), "true");
  assert.equal(updated.querySelector("pre").scrollTop, 67);
  assert.equal(updated.querySelector("code").textContent, command);
  assert.equal(dom.window.document.activeElement, updated.querySelector("[data-code-wrap]"));
  assert.equal(container.querySelector(".chat-background-title").textContent, translate("Background shell result"));
  const keys = [...container.querySelectorAll("[data-view-key]")].map(element => element.dataset.viewKey);
  assert.equal(new Set(keys).size, keys.length, "each disclosure/control has a unique restoration key");
});

test("response copying excludes hidden native context while log copying preserves exact source escapes", async testContext => {
  const { dom, container } = setup(testContext);
  let copied;
  Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async value => { copied = value; } } });
  const log = "\u001b[31mWarning\u001b[0m\r\n  ^\r\n";
  const records = [
    messageInfo({ id: "answer", type: "assistant", content: [{ type: "text", text: "## Answer\n\n**Check the output.**" }] }),
    ...fixture({ log }),
    messageInfo({ id: "system", type: "system", text: "Hidden native context" }),
  ];
  renderConversation(container, records);
  container.querySelector(".chat-copy").click(); await Promise.resolve();
  assert.equal(copied, "## Answer\n\n**Check the output.**");
  container.querySelector(".chat-background-log [data-code-copy]").click(); await Promise.resolve();
  assert.equal(copied, log);
  assert.equal(container.querySelector(".chat-background-log .tool-log > .code-block code").textContent, "Warning\n  ^\n");
  assert.equal(records[2].source.text.includes(log), true);
});
