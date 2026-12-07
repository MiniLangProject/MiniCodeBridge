import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { JSDOM } from "jsdom";
import { renderCodeBlock, getCodeBlockState, restoreCodeBlockState, MAX_HIGHLIGHT_CHARACTERS, MAX_HIGHLIGHT_LINE_CHARACTERS } from "../server/minicodebridge/static/code-view.mjs";
import { renderMarkdown } from "../server/minicodebridge/static/markdown.mjs";
import { setLanguage } from "../server/minicodebridge/static/i18n.mjs";

function render(source, options = {}) {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://bridge.test/" });
  const block = renderCodeBlock(source, { document: dom.window.document, deferHighlight: false, ...options });
  dom.window.document.body.append(block);
  return { dom, block };
}

test("highlighting produces only literal text and token spans, including hostile markup and metadata", () => {
  const source = '<script>alert(1)</script><img src="https://tracker.test/pixel" onerror="alert(1)">\n**not markdown** &amp;';
  const { dom, block } = render(source, { language: "html", filename: '<svg onload="alert(1)">.html' });
  assert.equal(block.dataset.codeHighlighted, "true");
  assert.equal(block.querySelector("code").textContent, source);
  assert.ok(block.querySelectorAll("code .token").length > 0);
  assert.equal(block.querySelectorAll("script,img,svg,a,strong,[src],[href],[onload],[onerror]").length, 0);
  assert.equal(block.querySelector(".code-block-filename").textContent, '<svg onload="alert(1)">.html');
  assert.ok([...block.querySelector("code").querySelectorAll("*")].every(node => node.tagName === "SPAN"));
  dom.window.close();
});

test("known explicit languages and filename extensions highlight without guessing from content", () => {
  const examples = [
    ["json", '{"ready":true,"count":12}'], ["python", 'def demo():\n    return "ready"'],
    ["javascript", 'const ready = true;'], ["typescript", 'const count: number = 12;'],
    ["jsx", 'const value = <span>ready</span>;'], ["tsx", 'const value: JSX.Element = <span>ready</span>;'],
    ["powershell", 'Write-Output "ready" # example'], ["bash", 'echo "$HOME" # example'],
    ["sql", 'SELECT name FROM users WHERE id = 1;'], ["c", 'int main(void) { return 0; }'],
    ["cpp", 'class Example { public: int value; };'], ["csharp", 'public class Example { public int Value; }'],
    ["css", '.example { color: red; }'],
  ];
  const dom = new JSDOM("<body>");
  for (const [language, source] of examples) {
    const block = renderCodeBlock(source, { document: dom.window.document, language, deferHighlight: false });
    assert.equal(block.dataset.codeHighlighted, "true", language);
    assert.equal(block.querySelector("code").textContent, source, language);
    assert.ok(block.querySelectorAll(".token").length, language);
  }
  const inferred = renderCodeBlock('def demo(): return 1', { document: dom.window.document, filename: 'K:\\examples\\source.py' });
  assert.equal(inferred.dataset.codeLanguage, "python");
  const plain = renderCodeBlock('def demo(): return 1', { document: dom.window.document, language: "text", filename: "source.py" });
  assert.equal(plain.dataset.codeHighlighted, "false");
  const unknown = renderCodeBlock('{"looks":"json"}', { document: dom.window.document, language: "unknown" });
  assert.equal(unknown.dataset.codeHighlighted, "false");
  assert.equal(unknown.querySelectorAll(".token").length, 0);
  dom.window.close();
});

test("MiniLang lexer highlighting covers its pinned keywords, strings, comments and numbers without rewriting text", () => {
  const source = '// invented example\nimport std.string as strings\nfunction demo()\n  const count = 0x2a\n  print "// literal <value>"\n  return true\nend function\n';
  const { dom, block } = render(source, { filename: "example.ml" });
  assert.equal(block.dataset.codeLanguage, "minilang");
  assert.equal(block.dataset.codeHighlighted, "true");
  assert.equal(block.querySelector("code").textContent, source);
  assert.ok([...block.querySelectorAll(".keyword")].some(token => token.textContent === "function"));
  assert.equal(block.querySelector(".string").textContent, '"// literal <value>"');
  assert.equal(block.querySelector(".number").textContent, "0x2a");
  assert.equal(block.querySelector(".boolean").textContent, "true");
  const newer = renderCodeBlock(source, { document: dom.window.document, filename: "example.ml2" });
  assert.equal(newer.dataset.codeHighlighted, "false");
  dom.window.close();
});

test("diff highlighting identifies additions, removals and hunk coordinates without executing embedded code", () => {
  const source = '@@ -1 +1 @@\n-<script>old()</script>\n+<img src=x onerror=alert(1)>\n';
  const { dom, block } = render(source, { language: "diff" });
  assert.equal(block.querySelector("code").textContent, source);
  assert.ok(block.querySelector(".token.deleted"));
  assert.ok(block.querySelector(".token.inserted"));
  assert.ok(block.querySelector(".token.coord"));
  assert.equal(block.querySelectorAll("script,img").length, 0);
  dom.window.close();
});

test("copy always receives exact original source despite normalized display, highlighting or wrapping", async () => {
  const source = '\u001b[31mred\u001b[0m\r\n\t<value>&amp;  \r\n';
  const shown = 'red\n\t<value>&amp;  \n';
  const { dom, block } = render(source, { displayText: shown, language: "html" });
  let copied;
  Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async value => { copied = value; } } });
  block.querySelector("[data-code-wrap]").click();
  block.querySelector("[data-code-copy]").click();
  await Promise.resolve();
  assert.equal(block.querySelector("code").textContent, shown);
  assert.equal(copied, source);
  assert.equal(block.querySelector("[data-code-copy]").textContent, "Copied");
  assert.equal(block.querySelector("[data-code-copy]").disabled, false);
  dom.window.close();
});

test("unavailable clipboard selects original text, including when display text was normalized", async () => {
  const source = '\u001b[31moriginal\u001b[0m\r\n';
  const { dom, block } = render(source, { displayText: "original\n" });
  block.querySelector("[data-code-copy]").click();
  await Promise.resolve();
  assert.equal(dom.window.getSelection().toString(), source);
  assert.equal(block.querySelector(".code-copy-original code").textContent, source);
  assert.equal(block.querySelector("[data-code-copy]").textContent, "Select code");
  dom.window.close();
});

test("wrapping and inner scroll can be restored using stable keys without changing source", () => {
  const { dom, block } = render('const value = "a long line";', { language: "js", key: "session:message:part:source" });
  block.querySelector("[data-code-wrap]").click();
  block.querySelector("pre").scrollTop = 90;
  block.querySelector("pre").scrollLeft = 25;
  const next = renderCodeBlock('const value = "a long line";', { document: dom.window.document, language: "js", key: "session:message:part:source" });
  restoreCodeBlockState(next, getCodeBlockState(block));
  assert.equal(next.classList.contains("code-wrap"), true);
  assert.equal(next.querySelector("[data-code-wrap]").getAttribute("aria-pressed"), "true");
  assert.equal(next.querySelector("pre").scrollTop, 90);
  assert.equal(next.querySelector("pre").scrollLeft, 25);
  assert.equal(next.dataset.viewKey, "session:message:part:source");
  assert.equal(next.querySelector("[data-code-copy]").dataset.viewKey, "session:message:part:source:copy");
  assert.equal(next.querySelector("[data-code-wrap]").dataset.viewKey, "session:message:part:source:wrap");
  assert.equal(next.querySelector("pre").dataset.viewKey, "session:message:part:source:code");
  dom.window.close();
});

test("large, very long-line or excessive-token sources fall back to complete literal text", () => {
  const examples = [
    'x'.repeat(MAX_HIGHLIGHT_CHARACTERS + 1),
    'x'.repeat(MAX_HIGHLIGHT_LINE_CHARACTERS + 1),
    '[1,2,3,4,5,6,7,8,9,0];\n'.repeat(500),
  ];
  const dom = new JSDOM("<body>");
  for (const source of examples) {
    const block = renderCodeBlock(source, { document: dom.window.document, language: "javascript", deferHighlight: false });
    assert.equal(block.dataset.codeHighlighted, "false");
    assert.equal(block.querySelector("code").textContent, source);
    assert.equal(block.querySelectorAll(".token").length, 0);
    assert.ok(block.querySelector("[data-code-copy]"));
  }
  dom.window.close();
});

test("code controls translate in place while language names and filenames remain source data", () => {
  const { dom, block } = render("literal", { language: "Copy", filename: "User" });
  setLanguage("de", { document: dom.window.document, persist: false });
  assert.equal(block.querySelector("[data-code-copy]").textContent, "Kopieren");
  assert.equal(block.querySelector("[data-code-wrap]").textContent, "Zeilenumbruch");
  assert.equal(block.querySelector(".markdown-code-language").textContent, "Copy");
  assert.equal(block.querySelector(".code-block-filename").textContent, "User");
  setLanguage("en", { document: dom.window.document, persist: false });
  dom.window.close();
});

test("highlighting waits for nested disclosures to open and never holds detached code in a global registry", async () => {
  const dom = new JSDOM("<body><details id='outer'><summary>Tools</summary><details id='inner'><summary>Output</summary></details></details></body>");
  const document = dom.window.document;
  const block = renderCodeBlock('const value = "literal";', { document, language: "javascript" });
  document.querySelector("#inner").append(block);
  await Promise.resolve();
  assert.equal(block.dataset.codeHighlightState, "deferred");
  assert.equal(block.querySelectorAll(".token").length, 0);
  document.querySelector("#inner").open = true;
  document.querySelector("#inner").dispatchEvent(new dom.window.Event("toggle"));
  assert.equal(block.dataset.codeHighlightState, "deferred");
  document.querySelector("#outer").open = true;
  document.querySelector("#outer").dispatchEvent(new dom.window.Event("toggle"));
  assert.equal(block.dataset.codeHighlighted, "true");
  assert.ok(block.querySelector(".token.keyword"));
  const detached = renderCodeBlock('const removed = true;', { document, language: "javascript" });
  document.querySelector("#inner").append(detached);
  detached.remove();
  await Promise.resolve();
  assert.equal(detached.dataset.codeHighlightState, "plain");
  assert.equal(detached.querySelectorAll(".token").length, 0);
  dom.window.close();
});

test("Markdown reuses safe source blocks and derives distinct stable fence keys", async () => {
  const dom = new JSDOM("<body>");
  const root = renderMarkdown('```json\n{"x":1}\n```\n\n```python\nprint("ok")\n```', { document: dom.window.document, key: "message:part" });
  dom.window.document.body.append(root);
  await Promise.resolve();
  const blocks = [...root.querySelectorAll("[data-code-block]")];
  assert.deepEqual(blocks.map(block => block.dataset.viewKey), ["message:part:fence:0", "message:part:fence:1"]);
  assert.ok(blocks.every(block => block.querySelector(".markdown-copy") && block.dataset.codeHighlighted === "true"));
  dom.window.close();
});

test("the pinned local highlighter matches its manifest and has no global Prism side effect", async () => {
  const base = new URL("../server/minicodebridge/static/vendor/", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("manifest.json", base), "utf8"));
  const entry = manifest.packages.find(value => value.name === "prismjs");
  assert.equal(entry.version, "1.30.0");
  assert.equal(createHash("sha256").update(await readFile(new URL(entry.file, base))).digest("hex"), entry.sha256);
  assert.match(await readFile(new URL(entry.license_file, base), "utf8"), /MIT LICENSE/);
  assert.equal(globalThis.Prism, undefined);
});
