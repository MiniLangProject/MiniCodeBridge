import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { renderMarkdown } from "../server/minicodebridge/static/markdown.mjs";

function render(source) {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://bridge.example/" });
  const root = renderMarkdown(source, { document: dom.window.document });
  dom.window.document.body.append(root);
  assert.equal(root.classList.contains("markdown-fallback"), false, "Markdown rendered rather than falling back to plain text");
  return { dom, root };
}

test("Markdown renders the screenshot's emphasis, paragraphs, lists and Unicode", () => {
  const { dom, root } = render("**Aktueller Stand (11:20):**\n\n**Shandalar (alles auf Kurs):**\n- **Welle 34–47 abgeschlossen:** 14 Merges gepusht.\n- Weitere Arbeit läuft.\n\nGrüße 🌍 und `PORT_PLAN.md`.");
  assert.equal(root.querySelector("p strong").textContent, "Aktueller Stand (11:20):");
  assert.equal(root.querySelectorAll("ul > li").length, 2);
  assert.equal(root.querySelector("li strong").textContent, "Welle 34–47 abgeschlossen:");
  assert.equal(root.querySelector("code").textContent, "PORT_PLAN.md");
  assert.match(root.textContent, /Grüße 🌍/);
  assert.doesNotMatch(root.textContent, /\*\*/);
  dom.window.close();
});

test("headings, nested lists, blockquotes, strikeout and soft breaks render structurally", () => {
  const { dom, root } = render("# Overview\n\n## Details\n\n> A *quoted* answer.\n\n3. Three\n   - Nested **item**\n4. Four\n\n~~Old~~ and new\nnext line\n\n---");
  assert.equal(root.querySelector("h1").textContent, "Overview");
  assert.equal(root.querySelector("h2").textContent, "Details");
  assert.equal(root.querySelector("blockquote em").textContent, "quoted");
  assert.equal(root.querySelector("ol").start, 3);
  assert.equal(root.querySelector("ol ul strong").textContent, "item");
  assert.equal(root.querySelector("del").textContent, "Old");
  assert.ok(root.querySelector("p br"));
  assert.ok(root.querySelector("hr"));
  dom.window.close();
});

test("GFM tables scroll independently and task lists remain inert", () => {
  const { dom, root } = render("| Name | State |\n| :--- | ---: |\n| Bridge | **Ready** |\n\n- [x] Built\n- [ ] Deployed");
  const wrapper = root.querySelector(".markdown-table-wrap");
  assert.equal(wrapper.tabIndex, 0);
  assert.equal(wrapper.getAttribute("role"), "region");
  assert.equal(wrapper.querySelectorAll("thead th[scope=col]").length, 2);
  assert.equal(wrapper.querySelector("tbody strong").textContent, "Ready");
  const tasks = [...root.querySelectorAll('input[type="checkbox"]')];
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map(task => task.checked), [true, false]);
  assert.ok(tasks.every(task => task.disabled && task.tabIndex === -1));
  assert.equal(root.querySelectorAll("li.markdown-task").length, 2);
  dom.window.close();
});

test("fenced code keeps exact literal text and copies only the code", async () => {
  const source = 'const value = "<img src=x onerror=alert(1)> &amp;";\nconsole.log(value);';
  const { dom, root } = render("```javascript\n" + source + "\n```");
  let copied;
  Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async text => { copied = text; } } });
  const code = root.querySelector(".markdown-code pre code");
  assert.equal(code.textContent, source);
  assert.equal(root.querySelector(".markdown-code-language").textContent, "javascript");
  assert.equal(root.querySelectorAll("img,script").length, 0);
  const button = root.querySelector(".markdown-copy");
  button.click();
  await Promise.resolve();
  assert.equal(copied, source);
  assert.equal(button.textContent, "Copied");
  assert.equal(button.disabled, false);
  dom.window.close();
});

test("copy failure selects the original code for manual copying", async () => {
  const { dom, root } = render("```\ncopy me\n```");
  const button = root.querySelector(".markdown-copy");
  button.click();
  await Promise.resolve();
  assert.equal(dom.window.getSelection().toString(), "copy me");
  assert.equal(button.textContent, "Select code");
  assert.equal(button.disabled, false);
  dom.window.close();
});

test("inline code, entities and unfinished fences preserve text safely", () => {
  const { dom, root } = render("Use `<script> &amp;` and &copy; with &lt;b&gt;.\n\n```python\nprint('streaming <value>')");
  assert.equal(root.querySelector("p code").textContent, "<script> &amp;");
  assert.match(root.querySelector("p").textContent, /© with <b>/);
  assert.equal(root.querySelector("pre code").textContent, "print('streaming <value>')");
  assert.equal(root.querySelectorAll("script,b").length, 0);
  dom.window.close();
});

test("raw HTML, event handlers, SVG and forms are displayed as text instead of elements", () => {
  const payload = '<script>alert(1)</script>\n\n<img src="https://tracker.example/pixel" onerror="alert(1)">\n\n<svg><a xlink:href="javascript:alert(1)">click</a></svg>\n\n<form><input name="csrf_token" value="bad"></form>\n\n<a id="account-button" onclick="alert(1)">spoof</a>';
  const { dom, root } = render(payload);
  assert.equal(root.querySelectorAll("script,img,svg,form,input,a,[id],[name]").length, 0);
  assert.match(root.textContent, /<script>alert\(1\)<\/script>/);
  assert.match(root.textContent, /https:\/\/tracker\.example\/pixel/);
  dom.window.close();
});

test("dangerous, obfuscated and relative URLs never become actionable links", () => {
  const payloads = [
    "[js](javascript:alert%281%29)",
    "[entity](jav&#x61;script:alert%281%29)",
    "[tab](java&#9;script:alert%281%29)",
    "[data](data:text/html;base64,PHNjcmlwdD4=)",
    "[file](file:///etc/passwd)",
    "[protocol-relative](//tracker.example/pixel)",
    "[portal-relative](/logout)",
    "[project-relative](../README.md)",
    "[credentials](https://user:password@example.com/)",
  ];
  const { dom, root } = render(payloads.join("\n\n"));
  assert.equal(root.querySelectorAll("a,[href],[src]").length, 0);
  for (const word of ["js", "entity", "tab", "data", "file", "portal-relative", "project-relative", "credentials"]) assert.ok(root.textContent.includes(word));
  dom.window.close();
});

test("web/email links stay usable with opener and referrer isolation", () => {
  const { dom, root } = render('[Docs](https://example.com/a?q=1&b=2 "Documentation") and <https://example.org> and [Email](mailto:hello@example.com)');
  const links = [...root.querySelectorAll("a")];
  assert.equal(links.length, 3);
  assert.equal(links[0].href, "https://example.com/a?q=1&b=2");
  assert.equal(links[0].title, "Documentation");
  assert.ok(links.every(link => link.target === "_blank" && link.rel.includes("noopener") && link.rel.includes("noreferrer") && link.referrerPolicy === "no-referrer"));
  dom.window.close();
});

test("Markdown images require an explicit click and unsafe images stay text", () => {
  const { dom, root } = render('![A diagram](https://images.example/diagram.png "Diagram")\n\n![unsafe](data:image/svg+xml;base64,PHN2Zz4=)');
  assert.equal(root.querySelectorAll("img,picture,source,[src],iframe,object").length, 0);
  assert.equal(root.querySelector("a.markdown-image").href, "https://images.example/diagram.png");
  assert.equal(root.querySelector("a.markdown-image").textContent, "Image: A diagram");
  assert.equal(root.querySelector("span.markdown-image").textContent, "Image: unsafe");
  dom.window.close();
});

test("parser metacharacters in code language and link titles cannot create attributes", () => {
  const { dom, root } = render('```x\"onmouseover=\"alert(1)\n<script>literal</script>\n```\n\n[Link](https://example.com "\" onmouseover=\"alert(1)")');
  assert.equal(root.querySelectorAll("[onmouseover],[onclick],script,img").length, 0);
  assert.equal(root.querySelector("pre code").textContent, "<script>literal</script>");
  dom.window.close();
});
