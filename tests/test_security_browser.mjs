import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { renderMarkdown, MAX_MARKDOWN_CHARACTERS, MAX_MARKDOWN_LINES, MAX_MARKDOWN_LINE_CHARACTERS } from "../server/minicodebridge/static/markdown.mjs";

test("large untrusted Markdown stays complete literal text without expanding the DOM", () => {
  const dom = new JSDOM("<body>");
  const sources = [
    "- a\n".repeat(16384), // Previously created 16,385 live elements from 64 KiB.
    "[".repeat(MAX_MARKDOWN_LINE_CHARACTERS + 1),
    "x\n".repeat(MAX_MARKDOWN_LINES),
    "x ".repeat(MAX_MARKDOWN_CHARACTERS / 2 + 1),
    "<b>".repeat(3000),
  ];
  for (const source of sources) {
    const root = renderMarkdown(source, { document: dom.window.document });
    assert.equal(root.classList.contains("markdown-fallback"), true);
    assert.equal(root.textContent, source);
    assert.equal(root.childNodes.length, 1);
    assert.equal(root.querySelectorAll("*").length, 0);
  }
  dom.window.close();
});

test("ordinary rich Markdown remains formatted and malicious source remains inert", () => {
  const dom = new JSDOM("<body>");
  const source = '# Status\n\n**Complete**\n\n- One\n- Two\n\n<script>alert(1)</script>\n\n![tracker](https://tracker.example/pixel)';
  const root = renderMarkdown(source, { document: dom.window.document });
  assert.equal(root.classList.contains("markdown-fallback"), false);
  assert.equal(root.querySelector("h1").textContent, "Status");
  assert.equal(root.querySelector("strong").textContent, "Complete");
  assert.equal(root.querySelectorAll("li").length, 2);
  assert.equal(root.querySelectorAll("script,img,[src],[onerror]").length, 0);
  assert.equal(root.querySelector("a").rel.includes("noopener"), true);
  dom.window.close();
});
