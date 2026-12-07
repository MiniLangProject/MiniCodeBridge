import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { COMPACT_MEDIA_QUERY, initializeWorkspaceLayout } from "../server/minicodebridge/static/workspace-layout.mjs";
import { setLanguage } from "../server/minicodebridge/static/i18n.mjs";

/** Native focus trapping and real geometry are covered by the browser suite.
 * These controlled doubles exercise our relocation, state and event ordering. */
function fixture({ compact = false, preference, blockedStorage = false, visualViewport = true } = {}) {
  const dom = new JSDOM(`<!doctype html><html lang="en"><head><style>
    [hidden] { display: none !important; }
    body[data-layout="wide"] #app-menu-toggle { display: none; }
    dialog:not([open]) { display: none; }
    #prompt-input { box-sizing: border-box; padding: 9px; border: 1px solid; min-height: 44px; max-height: 160px; }
  </style></head><body>
    <header id="topbar"><a id="brand" href="/">MiniCodeBridge</a>
      <div id="app-navigation"><nav>
        <button id="nav-workspace" data-view="workspace" aria-current="page">Workspace</button>
        <button id="nav-devices" data-view="devices">Computers</button>
        <button id="account-button">Account</button>
      </nav><select id="language"><option value="en">English</option><option value="de">Deutsch</option></select></div>
      <button id="app-menu-toggle">Menu</button>
    </header>
    <main id="main-content">
      <section id="view-workspace">
        <aside id="workspace-sidebar"><select id="project-select"><option value="source-id">Original project</option></select><input id="session-search" value="local filter"><button id="session-item">Original title</button><button id="add-computer-sidebar">Pair</button></aside>
        <section id="conversation-panel"><h1 id="conversation-title" tabindex="-1">Source title</h1>
          <button id="sidebar-toggle"><span class="sidebar-toggle-label">Conversations</span></button>
          <details id="conversation-actions-menu"><summary id="conversation-actions-toggle"><svg><path></path></svg></summary><div><button id="rename-session-button">Rename</button><button id="delete-session-button">Delete</button><button id="export-session-button">Export</button></div></details>
          <div id="conversation-scroll"><p>Original transcript</p></div>
          <form id="composer-form"><textarea id="prompt-input" rows="1"></textarea><select id="model-select"><option value="source-provider/model-id">Untranslated model</option></select><button type="button" id="model-details-toggle">Info</button><p id="model-status" hidden>Routine status</p></form>
        </section>
      </section>
      <section id="view-devices" hidden><h1 id="computers-title">Computers</h1><button id="add-computer-button">Pair</button></section>
    </main>
    <dialog id="app-menu-dialog"><h2>Menu</h2><button id="app-menu-close">Close</button><div id="app-menu-content"></div></dialog>
    <dialog id="workspace-drawer"><h2>Conversations</h2><button id="sidebar-close">Close</button><div id="workspace-drawer-content"></div></dialog>
    <dialog id="password-dialog"><input id="password-input"><button id="password-close">Close</button></dialog>
    <dialog id="pairing-dialog"><button id="pairing-close">Close</button></dialog>
  </body></html>`, { url: "https://bridge.test/", pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const element = id => document.getElementById(id);
  const media = new window.EventTarget();
  media.matches = compact;
  window.matchMedia = query => { assert.equal(query, COMPACT_MEDIA_QUERY); return media; };
  const viewport = new window.EventTarget();
  Object.assign(viewport, { height: 800, offsetTop: 0, scale: 1 });
  if (visualViewport) window.visualViewport = viewport;
  let frameId = 0;
  const frames = new Map();
  window.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
  window.cancelAnimationFrame = id => frames.delete(id);
  const flushFrames = () => {
    for (const [id, callback] of [...frames]) { frames.delete(id); callback(0); }
  };
  const calls = [];
  for (const dialog of document.querySelectorAll("dialog")) {
    let returnTarget;
    dialog.showModal = function () {
      assert.equal(this.open, false);
      calls.push(`open:${this.id}`);
      returnTarget = document.activeElement;
      this.open = true;
      this.querySelector("button, input, select")?.focus();
    };
    dialog.close = function () {
      if (!this.open) return;
      calls.push(`close:${this.id}`);
      this.open = false;
      returnTarget?.focus();
      queueMicrotask(() => this.dispatchEvent(new window.Event("close")));
    };
    dialog.getBoundingClientRect = () => ({ left: 20, right: 360, top: 10, bottom: 600, width: 340, height: 590 });
  }
  if (preference !== undefined) window.localStorage.setItem("mcb.sidebar.collapsed", preference);
  if (blockedStorage) Object.defineProperty(window, "localStorage", { get() { throw new Error("Storage is blocked"); } });
  let inputWidth = 400;
  const input = element("prompt-input");
  Object.defineProperties(input, {
    clientWidth: { get: () => inputWidth },
    scrollHeight: { get: () => Math.max(1, input.value.split("\n").length) * 22 + 18 },
    clientHeight: { get: () => Math.min(160, Math.max(44, Number.parseFloat(input.style.height) || 44)) },
  });
  const scroll = element("conversation-scroll");
  let scrollTop = 500;
  Object.defineProperties(scroll, {
    scrollHeight: { get: () => 1200 },
    clientHeight: { get: () => 600 - (input.clientHeight - 44) - (element("model-status").hidden ? 0 : 40) },
    scrollTop: { get: () => scrollTop, set: value => { scrollTop = Math.max(0, Math.min(1200 - scroll.clientHeight, value)); } },
  });
  let networkCalls = 0;
  window.fetch = () => { networkCalls += 1; throw new Error("Layout must not make requests"); };
  const layout = initializeWorkspaceLayout({ document });
  const setCompact = value => { media.matches = value; media.dispatchEvent(new window.Event("change")); };
  const setViewport = values => { Object.assign(viewport, values); viewport.dispatchEvent(new window.Event("resize")); flushFrames(); };
  const clickBackdrop = dialog => {
    dialog.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, clientX: 500, clientY: 100 }));
    dialog.dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 500, clientY: 100 }));
  };
  const cleanup = () => { layout.destroy(); setLanguage("en", { document, persist: false }); dom.window.close(); };
  return { dom, window, document, element, media, viewport, calls, frames, layout, setCompact, setViewport, clickBackdrop, flushFrames, cleanup, setWidth: value => { inputWidth = value; }, networkCalls: () => networkCalls };
}

test("compact layout moves the same controls and restores their exact original positions", () => {
  const f = fixture();
  try {
    const navigation = f.element("app-navigation"), sidebar = f.element("workspace-sidebar");
    const input = f.element("prompt-input");
    input.value = "Draft with **original** formatting";
    input.setSelectionRange(6, 14);
    f.element("language").value = "de";
    let clicked = 0;
    f.element("session-item").addEventListener("click", () => clicked++);
    f.setCompact(true);
    assert.equal(f.document.body.dataset.layout, "compact");
    assert.equal(navigation.parentElement, f.element("app-menu-content"));
    assert.equal(sidebar.parentElement, f.element("workspace-drawer-content"));
    assert.equal(f.element("app-menu-dialog").open, false);
    assert.equal(f.element("workspace-drawer").open, false);
    f.element("sidebar-toggle").click();
    f.element("session-item").click();
    assert.equal(clicked, 1);
    f.setCompact(false);
    assert.equal(f.element("brand").nextElementSibling, navigation);
    assert.equal(navigation.nextElementSibling, f.element("app-menu-toggle"));
    assert.equal(f.element("view-workspace").firstElementChild, sidebar);
    assert.equal(sidebar.nextElementSibling, f.element("conversation-panel"));
    assert.equal(f.document.querySelectorAll("#project-select").length, 1);
    assert.equal(f.document.querySelectorAll("#app-navigation").length, 1);
    assert.equal(input.value, "Draft with **original** formatting");
    assert.deepEqual([input.selectionStart, input.selectionEnd], [6, 14]);
    assert.equal(f.element("language").value, "de");
    assert.equal(f.element("model-select").value, "source-provider/model-id");
    assert.equal(f.element("session-search").value, "local filter");
    assert.equal(f.element("conversation-title").textContent, "Source title");
    assert.equal(f.networkCalls(), 0);
  } finally { f.cleanup(); }
});

test("desktop sidebar preference survives compact drawers without controlling their open state", () => {
  const f = fixture({ preference: "true" });
  try {
    assert.equal(f.element("workspace-sidebar").hidden, true);
    assert.equal(f.document.body.classList.contains("sidebar-collapsed"), true);
    f.setCompact(true);
    assert.equal(f.element("workspace-sidebar").hidden, false);
    assert.equal(f.document.body.classList.contains("sidebar-collapsed"), false);
    assert.equal(f.element("workspace-drawer").open, false);
    f.element("sidebar-toggle").click();
    assert.equal(f.element("workspace-drawer").open, true);
    assert.equal(f.element("sidebar-toggle").getAttribute("aria-controls"), "workspace-drawer");
    f.element("sidebar-close").click();
    assert.equal(f.window.localStorage.getItem("mcb.sidebar.collapsed"), "true");
    f.setCompact(false);
    assert.equal(f.element("workspace-sidebar").hidden, true);
    assert.equal(f.element("sidebar-toggle").getAttribute("aria-controls"), "workspace-sidebar");
    f.element("sidebar-toggle").click();
    assert.equal(f.element("workspace-sidebar").hidden, false);
    assert.equal(f.window.localStorage.getItem("mcb.sidebar.collapsed"), "false");
  } finally { f.cleanup(); }
});

test("blocked storage leaves collapse and drawer choices usable in the current page", () => {
  const f = fixture({ blockedStorage: true });
  try {
    assert.doesNotThrow(() => f.element("sidebar-toggle").click());
    assert.equal(f.element("workspace-sidebar").hidden, true);
    f.setCompact(true);
    f.element("sidebar-toggle").click();
    assert.equal(f.element("workspace-drawer").open, true);
    f.setCompact(false);
    assert.equal(f.element("workspace-sidebar").hidden, true);
  } finally { f.cleanup(); }
});

test("native panel Escape and backdrop dismissal restore the visible opener", async () => {
  const f = fixture({ compact: true });
  try {
    f.element("app-menu-toggle").focus();
    f.element("app-menu-toggle").click();
    const cancel = new f.window.Event("cancel", { cancelable: true });
    f.element("app-menu-dialog").dispatchEvent(cancel);
    assert.equal(cancel.defaultPrevented, true);
    assert.equal(f.element("app-menu-dialog").open, false);
    assert.equal(f.document.activeElement, f.element("app-menu-toggle"));
    f.element("sidebar-toggle").focus();
    f.element("sidebar-toggle").click();
    // Empty padding inside the dialog is not a backdrop.
    f.element("workspace-drawer").dispatchEvent(new f.window.MouseEvent("click", { bubbles: true, clientX: 30, clientY: 30 }));
    assert.equal(f.element("workspace-drawer").open, true);
    f.clickBackdrop(f.element("workspace-drawer"));
    assert.equal(f.element("workspace-drawer").open, false);
    assert.equal(f.document.activeElement, f.element("sidebar-toggle"));
    await Promise.resolve();
    assert.equal(f.document.activeElement, f.element("sidebar-toggle"));
  } finally { f.cleanup(); }
});

test("account handoff closes navigation before opening a modal and queued close events do not steal focus", async () => {
  const f = fixture({ compact: true });
  try {
    f.element("account-button").addEventListener("click", () => {
      assert.equal(f.element("app-menu-dialog").open, false);
      f.element("password-dialog").showModal();
    });
    f.element("app-menu-toggle").focus();
    f.element("app-menu-toggle").click();
    f.element("account-button").focus();
    f.element("account-button").click();
    assert.deepEqual(f.calls, ["open:app-menu-dialog", "close:app-menu-dialog", "open:password-dialog"]);
    await Promise.resolve();
    assert.equal(f.document.activeElement, f.element("password-input"));
    assert.equal(f.layout.focusControl("account-button"), false);
    assert.equal(f.document.activeElement, f.element("password-input"));
    f.element("password-dialog").close();
    f.layout.focusControl("account-button");
    assert.equal(f.document.activeElement, f.element("app-menu-toggle"));
  } finally { f.cleanup(); }
});

test("resizing open panels restores nodes before choosing a visible focus destination", () => {
  const f = fixture({ compact: true, preference: "true" });
  try {
    f.element("app-menu-toggle").click();
    f.element("account-button").focus();
    f.setCompact(false);
    assert.equal(f.element("app-menu-dialog").open, false);
    assert.equal(f.element("account-button").closest("dialog"), null);
    assert.equal(f.document.activeElement, f.element("account-button"));
    f.setCompact(true);
    assert.equal(f.document.activeElement, f.element("app-menu-toggle"));
    f.element("sidebar-toggle").click();
    f.element("session-search").focus();
    f.setCompact(false);
    assert.equal(f.element("workspace-drawer").open, false);
    assert.equal(f.element("workspace-sidebar").hidden, true);
    assert.equal(f.document.activeElement, f.element("sidebar-toggle"));
    assert.equal(f.document.querySelector("[inert]"), null);
  } finally { f.cleanup(); }
});

test("explicit navigation and session selection close drawers and focus destination headings", () => {
  const f = fixture({ compact: true });
  try {
    f.element("app-menu-toggle").click();
    f.element("view-workspace").hidden = true;
    f.element("view-devices").hidden = false;
    f.layout.onViewChange("devices");
    assert.equal(f.element("app-menu-dialog").open, false);
    assert.equal(f.document.activeElement, f.element("computers-title"));
    f.element("view-workspace").hidden = false;
    f.element("view-devices").hidden = true;
    f.layout.onViewChange("workspace");
    f.element("sidebar-toggle").click();
    f.layout.onSessionChange();
    assert.equal(f.element("workspace-drawer").open, false);
    assert.equal(f.document.activeElement, f.element("conversation-title"));
    f.element("prompt-input").focus();
    f.layout.onSessionChange();
    assert.equal(f.document.activeElement, f.element("prompt-input"));
  } finally { f.cleanup(); }
});

test("action menus close on outside click or Escape and hidden actions restore to their summary", () => {
  const f = fixture();
  try {
    const menu = f.element("conversation-actions-menu"), summary = f.element("conversation-actions-toggle");
    menu.open = true;
    f.element("rename-session-button").focus();
    const escape = new f.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    f.document.activeElement.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(menu.open, false);
    assert.equal(f.document.activeElement, summary);
    menu.open = true;
    f.element("conversation-title").click();
    assert.equal(menu.open, false);
    f.layout.focusControl("rename-session-button");
    assert.equal(f.document.activeElement, summary);
    menu.open = true;
    let closedBeforeAction = false;
    f.element("rename-session-button").addEventListener("click", () => { closedBeforeAction = !menu.open; });
    f.element("rename-session-button").click();
    assert.equal(closedBeforeAction, true);
    assert.equal(menu.open, false);
    menu.hidden = true;
    f.layout.focusControl("rename-session-button");
    assert.equal(f.document.activeElement, f.element("conversation-title"));
  } finally { f.cleanup(); }
});

test("routine model details are optional and important messages cannot be hidden", () => {
  const f = fixture();
  try {
    const status = f.element("model-status"), toggle = f.element("model-details-toggle");
    assert.equal(status.hidden, true);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    toggle.click();
    assert.equal(status.hidden, false);
    toggle.click();
    status.dataset.statusImportant = "true";
    f.layout.refreshModelStatus();
    assert.equal(status.hidden, false);
    toggle.click();
    assert.equal(status.hidden, false);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    status.dataset.statusImportant = "false";
    f.layout.refreshModelStatus();
    assert.equal(status.hidden, true);
    status.classList.add("model-error");
    f.layout.refreshModelStatus();
    assert.equal(status.hidden, false);
    status.tabIndex = 0;
    status.focus();
    status.classList.remove("model-error");
    f.layout.refreshModelStatus();
    assert.equal(status.hidden, true);
    assert.equal(f.document.activeElement, toggle);
    assert.equal(f.element("model-select").value, "source-provider/model-id");
  } finally { f.cleanup(); }
});

test("composer grows and shrinks while retaining draft selection and reading position", () => {
  const f = fixture();
  try {
    const input = f.element("prompt-input"), scroll = f.element("conversation-scroll");
    scroll.scrollTop = 100;
    input.value = "line\n".repeat(15);
    input.setSelectionRange(3, 8);
    input.dispatchEvent(new f.window.Event("input"));
    assert.ok(Number.parseFloat(input.style.height) > 160);
    assert.equal(input.style.overflowY, "auto");
    assert.equal(input.value, "line\n".repeat(15));
    assert.deepEqual([input.selectionStart, input.selectionEnd], [3, 8]);
    assert.equal(scroll.scrollTop, 100);
    // Programmatic draft restoration/send reset uses the same public hook.
    input.value = "Short draft";
    input.setSelectionRange(2, 5);
    f.layout.refreshComposer();
    assert.ok(Number.parseFloat(input.style.height) < 70);
    assert.equal(input.style.overflowY, "hidden");
    assert.deepEqual([input.selectionStart, input.selectionEnd], [2, 5]);
    scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
    input.value = "new line\n".repeat(8);
    f.layout.refreshComposer();
    assert.equal(scroll.scrollTop, scroll.scrollHeight - scroll.clientHeight);
    f.element("composer-form").hidden = true;
    const hiddenHeight = input.style.height;
    input.value = "";
    f.layout.refreshComposer();
    assert.equal(input.style.height, hiddenHeight);
    f.element("composer-form").hidden = false;
    f.layout.refreshComposer();
    assert.ok(Number.parseFloat(input.style.height) < 70);
  } finally { f.cleanup(); }
});

test("VisualViewport follows unit-scale keyboard geometry and yields to pinch zoom", () => {
  const f = fixture({ compact: true });
  try {
    const style = f.document.documentElement.style;
    assert.equal(style.getPropertyValue("--mcb-viewport-height"), "800px");
    f.setViewport({ height: 360, offsetTop: 28 });
    assert.equal(style.getPropertyValue("--mcb-viewport-height"), "360px");
    assert.equal(style.getPropertyValue("--mcb-viewport-top"), "28px");
    f.setViewport({ scale: 2, height: 180, offsetTop: 70 });
    assert.equal(style.getPropertyValue("--mcb-viewport-height"), "");
    assert.equal(style.getPropertyValue("--mcb-viewport-top"), "");
    f.setViewport({ scale: 1, height: 400, offsetTop: -4 });
    assert.equal(style.getPropertyValue("--mcb-viewport-height"), "400px");
    assert.equal(style.getPropertyValue("--mcb-viewport-top"), "0px");
    f.setViewport({ height: 0 });
    assert.equal(style.getPropertyValue("--mcb-viewport-height"), "");
    f.setViewport({ height: 400 });
    f.setCompact(false);
    assert.equal(style.getPropertyValue("--mcb-viewport-height"), "");
  } finally { f.cleanup(); }
});

test("missing VisualViewport keeps CSS viewport fallbacks and cross-tab collapse never opens a drawer", () => {
  const f = fixture({ compact: true, visualViewport: false });
  try {
    assert.equal(f.document.documentElement.style.getPropertyValue("--mcb-viewport-height"), "");
    f.window.dispatchEvent(new f.window.StorageEvent("storage", { key: "mcb.sidebar.collapsed", newValue: "true" }));
    assert.equal(f.element("workspace-drawer").open, false);
    assert.equal(f.element("workspace-sidebar").hidden, false);
    f.setCompact(false);
    assert.equal(f.element("workspace-sidebar").hidden, true);
    f.window.dispatchEvent(new f.window.StorageEvent("storage", { key: "mcb.sidebar.collapsed", newValue: "false" }));
    assert.equal(f.element("workspace-sidebar").hidden, false);
  } finally { f.cleanup(); }
});

test("cross-tab collapse retains a visible focus destination even if hiding immediately blurs a sidebar control", () => {
  const f = fixture();
  try {
    const sidebar = f.element("workspace-sidebar");
    const hidden = Object.getOwnPropertyDescriptor(f.window.HTMLElement.prototype, "hidden");
    Object.defineProperty(sidebar, "hidden", {
      get() { return hidden.get.call(this); },
      set(value) {
        const active = f.document.activeElement;
        hidden.set.call(this, value);
        if (value && this.contains(active)) active.blur();
      },
    });
    f.element("project-select").focus();
    f.window.dispatchEvent(new f.window.StorageEvent("storage", { key: "mcb.sidebar.collapsed", newValue: "true" }));
    assert.equal(sidebar.hidden, true);
    assert.equal(f.document.activeElement, f.element("sidebar-toggle"));
  } finally { f.cleanup(); }
});

test("dynamic layout labels change language without rewriting drafts or source titles", () => {
  const f = fixture();
  try {
    f.element("prompt-input").value = "Show conversations";
    setLanguage("de", { document: f.document, persist: false });
    assert.equal(f.element("sidebar-toggle").getAttribute("aria-label"), "Unterhaltungen ausblenden");
    f.element("sidebar-toggle").click();
    assert.equal(f.element("sidebar-toggle").getAttribute("aria-label"), "Unterhaltungen anzeigen");
    assert.equal(f.element("sidebar-toggle").querySelector("span").textContent, "Unterhaltungen anzeigen");
    f.setCompact(true);
    f.element("app-menu-toggle").click();
    assert.equal(f.element("app-menu-toggle").title, "Navigation schließen");
    assert.equal(f.element("prompt-input").value, "Show conversations");
    assert.equal(f.element("conversation-title").textContent, "Source title");
  } finally { f.cleanup(); }
});

test("destroy closes panels, removes listeners and scheduled frames, and restores original nodes and styles", () => {
  const f = fixture({ compact: true });
  try {
    const navigation = f.element("app-navigation"), sidebar = f.element("workspace-sidebar");
    f.element("sidebar-toggle").click();
    f.window.dispatchEvent(new f.window.Event("resize"));
    assert.equal(f.frames.size, 1);
    f.layout.destroy();
    assert.equal(f.frames.size, 0);
    assert.equal(f.element("workspace-drawer").open, false);
    assert.equal(navigation.parentElement, f.element("topbar"));
    assert.equal(sidebar.parentElement, f.element("view-workspace"));
    assert.equal(f.document.body.hasAttribute("data-layout"), false);
    assert.equal(f.document.documentElement.style.getPropertyValue("--mcb-viewport-height"), "");
    assert.equal(f.element("prompt-input").style.height, "");
    f.element("sidebar-toggle").click();
    assert.equal(f.element("workspace-drawer").open, false);
    f.setCompact(false);
    assert.equal(f.document.body.hasAttribute("data-layout"), false);
    assert.doesNotThrow(() => f.layout.destroy());
  } finally { f.cleanup(); }
});
