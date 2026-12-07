import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { setLanguage } from "../server/minicodebridge/static/i18n.mjs";
import { renderSessionActivity, updateSessionActivity } from "../server/minicodebridge/static/session-activity.mjs";

function fixture(t) {
  const dom = new JSDOM('<html lang="en"><body><button class="session-item"><span class="session-title-row"><span class="session-title">Original conversation</span></span></button></body></html>', { url: "https://bridge.example.test/" });
  t.after(() => {
    setLanguage("en", { document: dom.window.document, persist: false });
    dom.window.close();
  });
  setLanguage("en", { document: dom.window.document, persist: false });
  return { dom, document: dom.window.document };
}

test("each authoritative state has its own accessible status without altering source data", t => {
  const { document } = fixture(t);
  const labels = {
    busy: "OpenCode is working",
    retry: "OpenCode is retrying",
    idle: "OpenCode is idle",
    unknown: "Activity status unavailable",
  };
  for (const [type, label] of Object.entries(labels)) {
    const source = Object.freeze({ type, message: "Original upstream data" });
    const element = renderSessionActivity(source, { document });
    assert.equal(element.ownerDocument, document);
    assert.equal(element.dataset.activity, type);
    assert.equal(element.getAttribute("role"), "img");
    assert.equal(element.getAttribute("aria-label"), label);
    assert.equal(element.title, label);
    assert.equal(element.hasAttribute("tabindex"), false, "the parent conversation button owns keyboard focus");
    assert.equal(element.hasAttribute("aria-live"), false, "polling must not repeatedly announce every sidebar row");
    assert.equal(element.textContent, "", "activity glyphs do not overwrite or duplicate the title");
    assert.deepEqual(source, { type, message: "Original upstream data" });
  }
});

test("missing, malformed and unrecognized status never implies activity or idleness", t => {
  const { document } = fixture(t);
  for (const source of [null, undefined, {}, { type: "running" }, { type: "toString" }, { type: "__proto__" }, { type: '<img src=x onerror="alert(1)">' }]) {
    const element = renderSessionActivity(source, { document });
    assert.equal(element.dataset.activity, "unknown");
    assert.equal(element.title, "Activity status unavailable");
    assert.equal(element.childNodes.length, 0);
  }
});

test("updates retain the row and badge identity, focus and original title while clearing stale busy state", t => {
  const { document } = fixture(t);
  const row = document.querySelector(".session-item");
  const title = document.querySelector(".session-title");
  const badge = renderSessionActivity({ type: "busy" }, { document });
  title.before(badge);
  row.focus();
  const original = row.innerHTML;
  assert.equal(document.activeElement, row);
  for (const type of ["retry", "unknown", "idle", "busy"]) {
    assert.equal(updateSessionActivity(badge, { type }), badge);
    assert.equal(document.querySelector(".session-item"), row);
    assert.equal(document.querySelector(".session-activity"), badge);
    assert.equal(document.activeElement, row);
    assert.equal(badge.dataset.activity, type);
    assert.equal(title.textContent, "Original conversation");
  }
  assert.equal(row.innerHTML, original, "a return to the same status does not introduce nodes or markup drift");
});

test("tooltip and accessible label follow live language switches without rerendering the badge", t => {
  const { document } = fixture(t);
  const row = document.querySelector(".session-title-row");
  const badge = renderSessionActivity({ type: "busy" }, { document });
  row.prepend(badge);
  setLanguage("de", { document, persist: false });
  assert.equal(document.querySelector(".session-activity"), badge);
  assert.equal(badge.title, "OpenCode arbeitet");
  assert.equal(badge.getAttribute("aria-label"), "OpenCode arbeitet");
  updateSessionActivity(badge, { type: "retry" });
  assert.equal(badge.title, "OpenCode versucht es erneut");
  setLanguage("en", { document, persist: false });
  assert.equal(badge.title, "OpenCode is retrying");
  assert.equal(badge.getAttribute("aria-label"), "OpenCode is retrying");
  assert.equal(document.querySelector(".session-title").textContent, "Original conversation");
});
