import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

const source = await readFile(new URL("../server/minicodebridge/static/theme-init.js", import.meta.url), "utf8");

function fixture({ saved, savedChat, dark = false, blocked = false, legacy = false } = {}) {
  const dom = new JSDOM('<html><head><meta name="color-scheme" content="dark"></head><body></body></html>', {
    url: "https://bridge.example.test", runScripts: "outside-only",
  });
  const { window } = dom;
  let listener;
  const media = { matches: dark };
  media[legacy ? "addListener" : "addEventListener"] = (...args) => { listener = args.at(-1); };
  window.matchMedia = () => media;
  if (saved !== undefined) window.localStorage.setItem("mcb.theme", saved);
  if (savedChat !== undefined) window.localStorage.setItem("mcb.chat-colors", savedChat);
  if (blocked) Object.defineProperty(window, "localStorage", { get() { throw new Error("Storage blocked"); } });
  const events = [];
  const chatEvents = [];
  window.document.addEventListener("mcb:themechange", (event) => events.push({ ...event.detail }));
  window.document.addEventListener("mcb:chatcolorchange", (event) => chatEvents.push({ ...event.detail }));
  window.eval(source);
  return {
    window, events, chatEvents,
    changeSystem(dark) { media.matches = dark; listener?.({ matches: dark }); },
    close() { window.close(); },
  };
}

test("first paint follows system preference and exposes a bounded frozen controller", () => {
  for (const dark of [false, true]) {
    const f = fixture({ dark });
    assert.equal(f.window.document.documentElement.dataset.theme, dark ? "dark" : "light");
    assert.equal(f.window.MCBTheme.getPreference(), "system");
    assert.equal(f.window.document.querySelector('meta[name="color-scheme"]').content, dark ? "dark" : "light");
    assert.ok(Object.isFrozen(f.window.MCBTheme));
    assert.equal(f.window.MCBTheme.setPreference('" onclick="alert(1)'), false);
    assert.equal(f.window.MCBTheme.getPreference(), "system");
    f.close();
  }
});

test("a saved explicit choice survives system changes and persists manual selection", () => {
  const f = fixture({ saved: "light", dark: true });
  assert.equal(f.window.MCBTheme.getResolvedTheme(), "light");
  f.changeSystem(false);
  f.changeSystem(true);
  assert.equal(f.window.document.documentElement.dataset.theme, "light");
  assert.equal(f.window.MCBTheme.setPreference("dark"), true);
  assert.equal(f.window.localStorage.getItem("mcb.theme"), "dark");
  assert.equal(f.window.document.documentElement.dataset.theme, "dark");
  assert.deepEqual(f.events.at(-1), { preference: "dark", theme: "dark" });
  f.close();
});

test("system mode responds to OS changes and invalid saved values fall back safely", () => {
  const f = fixture({ saved: "unexpected", dark: false, legacy: true });
  assert.equal(f.window.MCBTheme.getPreference(), "system");
  f.changeSystem(true);
  assert.equal(f.window.MCBTheme.getResolvedTheme(), "dark");
  f.window.MCBTheme.setPreference("light");
  f.window.MCBTheme.setPreference("system");
  assert.equal(f.window.document.documentElement.dataset.theme, "dark");
  f.changeSystem(false);
  assert.equal(f.window.document.documentElement.dataset.theme, "light");
  f.close();
});

test("blocked storage does not prevent choosing an appearance for the current page", () => {
  const f = fixture({ dark: true, blocked: true });
  assert.equal(f.window.MCBTheme.getPreference(), "system");
  assert.doesNotThrow(() => f.window.MCBTheme.setPreference("light"));
  assert.equal(f.window.MCBTheme.getResolvedTheme(), "light");
  assert.equal(f.window.document.documentElement.dataset.theme, "light");
  f.close();
});

test("other tabs synchronize only the theme preference and clearing storage restores system", () => {
  const f = fixture({ saved: "dark", dark: false });
  const changed = (key, newValue, storageArea = f.window.localStorage) => f.window.dispatchEvent(new f.window.StorageEvent("storage", { key, newValue, storageArea }));
  changed("another.setting", "light");
  assert.equal(f.window.MCBTheme.getPreference(), "dark");
  changed("mcb.theme", "light", f.window.sessionStorage);
  assert.equal(f.window.MCBTheme.getPreference(), "dark");
  changed("mcb.theme", "light");
  assert.equal(f.window.MCBTheme.getResolvedTheme(), "light");
  changed(null, null);
  assert.equal(f.window.MCBTheme.getPreference(), "system");
  f.changeSystem(true);
  assert.equal(f.window.MCBTheme.getResolvedTheme(), "dark");
  f.close();
});

test("repeated bootstrap does not overwrite the controller or duplicate events", () => {
  const f = fixture();
  const initial = f.window.MCBTheme;
  const count = f.events.length;
  f.window.eval(source);
  assert.equal(f.window.MCBTheme, initial);
  assert.equal(f.events.length, count);
  f.close();
});

test("the chat palette is chosen independently of the light/dark appearance", () => {
  const f = fixture({ saved: "light", savedChat: "blue" });
  assert.equal(f.window.MCBChatColors.getPreference(), "blue");
  assert.equal(f.window.document.documentElement.dataset.chatColors, "blue");
  assert.ok(f.window.MCBChatColors.getSchemes().includes("contrast"));
  assert.equal(f.window.MCBChatColors.setPreference("rainbow"), false);
  assert.equal(f.window.MCBChatColors.getPreference(), "blue");
  f.window.MCBTheme.setPreference("dark");
  assert.equal(f.window.MCBTheme.getResolvedTheme(), "dark");
  assert.equal(f.window.document.documentElement.dataset.chatColors, "blue", "changing the appearance keeps the chat palette");
  assert.equal(f.window.MCBChatColors.setPreference("amber"), true);
  assert.equal(f.window.localStorage.getItem("mcb.chat-colors"), "amber");
  assert.equal(f.window.document.documentElement.dataset.chatColors, "amber");
  assert.deepEqual(f.chatEvents.at(-1), { preference: "amber" });
  assert.ok(Object.isFrozen(f.window.MCBChatColors));
  f.close();
});

test("unknown saved palettes fall back and only the palette key changes the palette across tabs", () => {
  const f = fixture({ savedChat: "neon" });
  assert.equal(f.window.MCBChatColors.getPreference(), "standard");
  const changed = (key, newValue, storageArea = f.window.localStorage) => f.window.dispatchEvent(new f.window.StorageEvent("storage", { key, newValue, storageArea }));
  changed("mcb.chat-colors", "violet");
  assert.equal(f.window.document.documentElement.dataset.chatColors, "violet");
  changed("mcb.theme", "light");
  assert.equal(f.window.document.documentElement.dataset.chatColors, "violet", "an appearance change from another tab keeps the palette");
  assert.equal(f.window.MCBTheme.getPreference(), "light");
  changed("mcb.chat-colors", "not-a-scheme");
  assert.equal(f.window.document.documentElement.dataset.chatColors, "standard");
  changed(null, null);
  assert.equal(f.window.document.documentElement.dataset.chatColors, "standard");
  assert.equal(f.window.MCBTheme.getPreference(), "system");
  f.close();
});
