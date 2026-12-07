import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  MAX_JSON_FORMAT_CHARS, MAX_TERMINAL_FORMAT_CHARS,
  renderLog, renderRawRecord, renderToolDetails,
} from "../server/minicodebridge/static/tool-view.mjs";

// Every fixture in this file is invented. No transcript or local project data.
function setup(t) {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://bridge.example.test/" });
  const copies = [];
  Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async value => { copies.push(value); } } });
  t.after(() => dom.window.close());
  return { document: dom.window.document, copies };
}

function descriptor(name, { input, content, output, error, metadata = {}, ...extra } = {}) {
  const state = { status: error === undefined ? "completed" : "error", metadata };
  if (input !== undefined) state.input = input;
  if (content !== undefined) state.content = content;
  if (output !== undefined) state.output = output;
  if (error !== undefined) state.error = error;
  const raw = { id: "fixture-tool", type: "tool", name, state, ...extra };
  return { name, status: state.status, input, output: content ?? output, error, metadata, exit: metadata.exit ?? null, truncated: metadata.truncated === true, raw };
}

function mount(document, element) { document.body.append(element); return element; }
const shownLog = element => element.querySelector(":scope > [data-code-block] [data-code-scroll] code").textContent;
const codeText = element => element.querySelector("[data-code-scroll] code").textContent;
const originalRecord = element => [...element.children].filter(child => child.matches(".tool-raw")).at(-1);
async function copy(element, copies) {
  element.querySelector("[data-code-copy]").click();
  await Promise.resolve();
  await Promise.resolve();
  return copies.at(-1);
}

test("native typed text output stays ordered and is not shown as escaped wrapper JSON", t => {
  const { document } = setup(t);
  const value = descriptor("shell", { input: { command: "example-command" }, content: [
    { type: "text", text: "first line\n  indented line" },
    { type: "text", text: "second <img src=x onerror=alert(1)>" },
  ] });
  const before = JSON.stringify(value.raw);
  const view = mount(document, renderToolDetails(value, { document, key: "ordered" }));
  const output = view.querySelector('[data-tool-section="output"]');
  assert.deepEqual([...output.querySelectorAll(".tool-output-block")].map(block => shownLog(block.querySelector(".tool-log"))), ["first line\n  indented line", "second <img src=x onerror=alert(1)>"]);
  assert.doesNotMatch(output.textContent, /"type"|"text"|stderr/);
  assert.equal(document.querySelector("img, script, [onerror]"), null);
  assert.equal(JSON.stringify(value.raw), before);
});

test("shell command, directory and additional options have separate readable views", async t => {
  const { document, copies } = setup(t);
  const command = 'example-command "a b"\r\n  --flag\r\n';
  const value = descriptor("shell", { input: { command, workdir: "C:\\Example\\project", timeout: 5000, background: true }, content: [{ type: "text", text: "acknowledged" }] });
  const view = mount(document, renderToolDetails(value, { document, key: "command" }));
  const commandView = view.querySelector('[data-tool-section="command"]');
  assert.equal(codeText(commandView), command);
  assert.equal(await copy(commandView, copies), command);
  assert.equal(view.querySelector('[data-tool-section="workdir"] code').textContent, "C:\\Example\\project");
  assert.match(view.textContent, /Additional input/);
  assert.match(view.textContent, /"timeout": 5000/);
  assert.deepEqual(JSON.parse(codeText(originalRecord(view))), value.raw);
  const explicit = renderToolDetails(descriptor("shell", { input: { command: 'pwsh -File "example.ps1"' } }), { document });
  assert.equal(explicit.querySelector('[data-tool-section="command"] [data-code-block]').dataset.codeLanguage, "powershell");
  assert.equal(commandView.querySelector("[data-code-block]").dataset.codeLanguage, undefined);
});

test("terminal controls affect presentation only and preserve caret indentation and exact copying", async t => {
  const { document, copies } = setup(t);
  const raw = "\u001b[31merror\u001b[0m\r\n    bad syntax\r\n    ^\r\n\u001b]8;;https://example.test/hidden\u0007literal label\u001b]8;;\u001b\\\n10%\r20%";
  const view = mount(document, renderLog(raw, { document, key: "terminal" }));
  assert.equal(shownLog(view), "error\n    bad syntax\n    ^\nliteral label\n10%\n20%");
  assert.equal(await copy(view, copies), raw);
  assert.equal(codeText(view.querySelector(".tool-raw")), raw);
  assert.match(view.textContent, /Copy preserves the original text/);
  assert.equal(view.querySelector("a, img, iframe, script"), null);
});

test("unknown and unfinished escape sequences remain available instead of swallowing log text", t => {
  const { document } = setup(t);
  const raw = "before\u001b]unfinished-output\n  keep everything\u001b[31";
  const view = renderLog(raw, { document });
  assert.equal(shownLog(view), raw);
  assert.equal(view.querySelector(".tool-raw"), null);
});

test("complete JSON is indented losslessly, including duplicate keys and large numeric lexemes", async t => {
  const { document, copies } = setup(t);
  const raw = ' {"id":900719925474099312345,"same":1,"same":2,"exponent":1e400,"text":"a\\n\\\"b","empty":{},"array":[true,null]} \n';
  const view = mount(document, renderLog(raw, { document, key: "json" }));
  const shown = shownLog(view);
  assert.match(shown, /^\{\n  "id": 900719925474099312345,/);
  assert.match(shown, /"same": 1,\n  "same": 2/);
  assert.match(shown, /"exponent": 1e400/);
  assert.match(shown, /"text": "a\\n\\\"b"/);
  assert.match(shown, /"empty": \{\}/);
  assert.equal(view.querySelector("[data-code-block]").dataset.codeLanguage, "json");
  assert.equal(await copy(view, copies), raw);
  assert.equal(codeText(view.querySelector(".tool-raw")), raw);
});

test("JSON-like logs and XML-like values remain literal when they are not complete JSON", t => {
  const { document } = setup(t);
  for (const raw of ['{"partial": true}\ncommand completed', '[not-json] <svg onload="alert(1)">', '<file-output path="example">\nraw\n</file-output>']) {
    const view = renderLog(raw, { document });
    assert.equal(shownLog(view), raw);
    assert.equal(view.querySelector("svg, file-output, [onload]"), null);
    assert.equal(view.querySelector(".tool-raw"), null);
  }
});

test("formatting limits preserve all large or deeply nested output without a truncated preview", async t => {
  const { document, copies } = setup(t);
  const largeJSON = JSON.stringify({ value: "x".repeat(MAX_JSON_FORMAT_CHARS + 10) });
  const large = mount(document, renderLog(largeJSON, { document }));
  assert.equal(shownLog(large), largeJSON);
  assert.equal(await copy(large, copies), largeJSON);
  assert.match(large.textContent, /full content is retained/);
  const nested = "[".repeat(40) + "0" + "]".repeat(40);
  const deep = renderLog(nested, { document });
  assert.equal(shownLog(deep), nested);
  assert.match(deep.textContent, /full text is retained/);
  const hugeTerminal = "\u001b[31m" + "x".repeat(MAX_TERMINAL_FORMAT_CHARS + 10);
  const terminal = renderLog(hugeTerminal, { document });
  assert.equal(shownLog(terminal), hugeTerminal);
});

test("supplied file patches and supplied line counts are shown without inventing a diff", async t => {
  const { document, copies } = setup(t);
  const patch = "--- before.py\n+++ after.py\n@@ -1 +1 @@\n-old()\n+new()\n";
  const value = descriptor("edit", { input: { path: "example.py", oldString: "old()", newString: "new()" }, content: [{ type: "text", text: "edit applied" }], metadata: { files: [{ file: "example.py", patch, additions: 17, deletions: 8, status: "modified" }] } });
  const view = mount(document, renderToolDetails(value, { document, key: "supplied-patch" }));
  const diff = view.querySelector(".tool-diff");
  assert.equal(codeText(diff), patch);
  assert.equal(await copy(diff, copies), patch);
  assert.match(diff.textContent, /17 additions/);
  assert.match(diff.textContent, /8 deletions/);
  assert.equal(diff.querySelector("[data-code-block]").dataset.codeLanguage, "diff");
  assert.equal(view.querySelector('[data-tool-section="before"], [data-tool-section="after"]'), null);
});

test("edits without a matching supplied patch show separate exact before and after source", async t => {
  const { document, copies } = setup(t);
  const before = "  old(<tag>)\r\n", after = "\tnew(<tag>)\r\n";
  const value = descriptor("edit", { input: { path: "example.ml", oldString: before, newString: after, replaceAll: false }, content: [{ type: "text", text: "changed" }] });
  const view = mount(document, renderToolDetails(value, { document }));
  assert.equal(codeText(view.querySelector('[data-tool-section="before"]')), before);
  const afterView = view.querySelector('[data-tool-section="after"]');
  assert.equal(codeText(afterView), after);
  assert.equal(await copy(afterView, copies), after);
  assert.equal(afterView.querySelector("[data-code-block]").dataset.codeLanguage, "minilang");
  assert.equal(view.querySelector(".tool-diff"), null);
  assert.equal(view.querySelector("tag"), null);
});

test("write input displays the filename and exact code without JSON newline escaping", async t => {
  const { document, copies } = setup(t);
  const source = 'print("<img src=x>")\r\n\tpass\r\n';
  const value = descriptor("write", { input: { path: "example.py", content: source }, content: [{ type: "text", text: "saved" }] });
  const view = mount(document, renderToolDetails(value, { document }));
  const content = view.querySelector('[data-tool-section="content"]');
  assert.equal(codeText(content), source);
  assert.equal(await copy(content, copies), source);
  assert.equal(content.querySelector("[data-code-block]").dataset.codeLanguage, "python");
  assert.equal(view.querySelector('[data-tool-section="path"] code').textContent, "example.py");
  assert.equal(view.querySelector("img"), null);
});

test("read, grep and glob output preserve literal source and log syntax", t => {
  const { document } = setup(t);
  const raw = "## literal heading\n<img src='https://example.test/never-fetch'>\n  [value]";
  for (const name of ["read", "grep", "glob"]) {
    const view = renderToolDetails(descriptor(name, { input: { path: "example.txt", pattern: "entry.*" }, content: [{ type: "text", text: raw }] }), { document });
    assert.equal(shownLog(view.querySelector('[data-tool-section="output"] .tool-log')), raw);
    assert.equal(view.querySelector(".markdown-body, img, a, iframe"), null);
  }
});

test("execute source and nested calls retain unknown call fields without unsafe markup", t => {
  const { document } = setup(t);
  const calls = [{ tool: "query", status: "completed", input: { namespace: "example", query: "value" }, future: { retained: true } }, { tool: "<script>bad</script>", status: "pending", input: { path: "example.txt" } }];
  const value = descriptor("execute", { input: { code: "const result = await example();\nreturn result;" }, output: { result: true }, metadata: { toolCalls: calls } });
  const view = renderToolDetails(value, { document });
  assert.equal(codeText(view.querySelector('[data-tool-section="code"]')), value.input.code);
  const rows = [...view.querySelectorAll(".tool-table tbody tr")];
  assert.equal(rows.length, 2);
  assert.deepEqual(JSON.parse(codeText(rows[0])), calls[0]);
  assert.match(rows[1].textContent, /<script>bad<\/script>/);
  assert.equal(view.querySelector("script"), null);
});

test("explicit skill Markdown is sanitized and exact metadata-matched wrappers retain original text", async t => {
  const { document, copies } = setup(t);
  const raw = '<skill_content name="example-skill">\n## Instructions\n\n**Example only**\n\n<img src=x onerror=alert(1)>\n</skill_content>';
  const value = descriptor("skill", { input: { id: "example-skill" }, content: [{ type: "text", text: raw }], metadata: { name: "example-skill" } });
  const view = mount(document, renderToolDetails(value, { document }));
  assert.equal(view.querySelector(".tool-skill-output .markdown-body h2").textContent, "Instructions");
  assert.equal(view.querySelector(".tool-skill-output .markdown-body strong").textContent, "Example only");
  assert.equal(await copy(view.querySelector(".tool-skill-output .tool-raw"), copies), raw);
  assert.equal(view.querySelector("img, script, skill_content, [onerror]"), null);
  const wrong = renderToolDetails(descriptor("skill", { content: [{ type: "text", text: raw }], metadata: { name: "another-skill" } }), { document });
  assert.equal(wrong.querySelector(".markdown-body"), null);
  assert.equal(shownLog(wrong.querySelector(".tool-log")), raw);
});

test("mixed or unfamiliar output blocks remain ordered and inspectable without fetching assets", t => {
  const { document } = setup(t);
  const image = { type: "future-image", url: "https://example.test/not-fetched", metadata: { original: true } };
  const value = descriptor("future-tool", { input: { option: "retained" }, content: [{ type: "text", text: "first", future: 1 }, image, { type: "text", text: "last" }], metadata: { arbitrary: { field: 1 } }, unknown: "original-tool-field" });
  const before = JSON.stringify(value.raw);
  const view = renderToolDetails(value, { document });
  const blocks = [...view.querySelectorAll(".tool-output-block")];
  assert.equal(blocks.length, 3);
  assert.equal(shownLog(blocks[0].querySelector(".tool-log")), "first");
  assert.deepEqual(JSON.parse(codeText(blocks[1])), image);
  assert.equal(shownLog(blocks[2].querySelector(".tool-log")), "last");
  assert.match(blocks[0].textContent, /Additional output data/);
  assert.deepEqual(JSON.parse(codeText(originalRecord(view))), value.raw);
  assert.equal(view.querySelector("img, video, audio, iframe, a[href]"), null);
  assert.equal(JSON.stringify(value.raw), before);
});

test("exit status, upstream truncation and structured errors remain explicit", t => {
  const { document } = setup(t);
  const value = descriptor("shell", { input: { command: "example-failure" }, metadata: { exit: 1, truncated: true }, error: { type: "CommandError", message: "failed <svg onload=alert(1)>", future: { available: true } } });
  const view = renderToolDetails(value, { document });
  assert.equal(view.querySelector(".tool-metadata-value").textContent, "1");
  assert.match(view.querySelector(".tool-notice-warning").textContent, /OpenCode truncated this output/);
  assert.deepEqual(JSON.parse(codeText(view.querySelector('[data-tool-section="error"]'))), value.error);
  assert.equal(view.querySelector("svg, [onload]"), null);
});

test("missing and explicitly empty output are distinguished, with complete original records available", t => {
  const { document } = setup(t);
  const missing = renderToolDetails(descriptor("shell", { input: { command: "example" } }), { document });
  assert.match(missing.querySelector('[data-tool-section="output"]').textContent, /No output was reported/);
  for (const output of ["", []]) {
    const value = descriptor("shell", { output });
    const view = renderToolDetails(value, { document });
    assert.match(view.querySelector('[data-tool-section="output"]').textContent, /Empty output/);
    assert.deepEqual(JSON.parse(codeText(originalRecord(view))), value.raw);
  }
  assert.match(renderLog("", { document }).textContent, /Empty output/);
});

test("raw records copy all original fields and stable keys identify separate controls", async t => {
  const { document, copies } = setup(t);
  const raw = { id: "example", additional: { future: [1, null, "<tag>"] }, text: "line\r\n  next" };
  const view = mount(document, renderRawRecord(raw, { document, key: "original" }));
  assert.equal(view.open, false);
  assert.equal(view.querySelector("summary").textContent, "Original record");
  assert.deepEqual(JSON.parse(await copy(view, copies)), raw);
  const keys = [...view.querySelectorAll("[data-view-key]")].map(element => element.dataset.viewKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(view.querySelector("tag"), null);
});
