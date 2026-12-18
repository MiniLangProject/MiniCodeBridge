import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { t, getLocale, getLanguage, setLanguage, bindText, message, applyTranslations } from "../server/minicodebridge/static/i18n.mjs";

function fixture(html = "", url = "https://bridge.test/") {
  const dom = new JSDOM(`<html lang="en"><body>${html}</body></html>`, { url });
  return dom;
}

test("English and German labels interpolate explicit parameters and use matching number/date locales", () => {
  setLanguage("en", { persist: false });
  assert.equal(t("Delete"), "Delete");
  assert.equal(getLocale(), "en-GB");
  setLanguage("de", { persist: false });
  assert.equal(t("Delete"), "Löschen");
  assert.equal(t("Conversation exported: {count} messages.", { count: 51 }), "Unterhaltung exportiert: 51 Nachrichten.");
  assert.equal((1234.5).toLocaleString(getLocale()), "1.234,5");
  assert.equal(t("Unregistered upstream error"), "Unregistered upstream error");
  assert.equal(setLanguage("fr", { persist: false }), false);
  assert.equal(getLanguage(), "de");
  setLanguage("en", { persist: false });
});

test("language changes update only explicit UI bindings and preserve source text, input and pending controls", () => {
  const dom = fixture('<button id="busy" disabled data-i18n="Saving…">Saving…</button><input id="draft" value="Delete"><div id="source">Delete</div><div id="notice"></div><input id="search" data-i18n-placeholder="Filter conversations…"><p id="model">User / Copy</p>');
  const document = dom.window.document;
  bindText(document.querySelector("#notice"), message("Delete “{title}” and its child conversations from local OpenCode? This removes their chat history and cannot be undone.", { title: '<svg onload="alert(1)">Copy</svg>' }));
  setLanguage("de", { document, persist: false });
  assert.equal(document.documentElement.lang, "de");
  assert.equal(document.querySelector("#busy").textContent, "Wird gespeichert…");
  assert.equal(document.querySelector("#busy").disabled, true);
  assert.equal(document.querySelector("#draft").value, "Delete");
  assert.equal(document.querySelector("#source").textContent, "Delete");
  assert.equal(document.querySelector("#model").textContent, "User / Copy");
  assert.equal(document.querySelector("#search").placeholder, "Unterhaltungen filtern…");
  assert.equal(document.querySelectorAll("svg").length, 0);
  assert.ok(document.querySelector("#notice").textContent.includes('<svg onload="alert(1)">Copy</svg>'));
  setLanguage("en", { document, persist: false });
  assert.ok(document.querySelector("#notice").textContent.startsWith('Delete “'));
  dom.window.close();
});

test("deferred nested errors can change language without translating arbitrary parameter values", () => {
  const dom = fixture('<p id="notice"></p><p id="model"></p>');
  bindText(dom.window.document.querySelector("#notice"), message("Could not load models: {error}", { error: message("Device is offline.") }));
  bindText(dom.window.document.querySelector("#model"), message("Session model · {model}", { model: "User" }));
  setLanguage("de", { document: dom.window.document, persist: false });
  assert.equal(dom.window.document.querySelector("#notice").textContent, "Modelle konnten nicht geladen werden: Der Rechner ist offline.");
  assert.equal(dom.window.document.querySelector("#model").textContent, "Modell der Unterhaltung · User");
  setLanguage("en", { document: dom.window.document, persist: false });
  dom.window.close();
});

test("a saved language updates its cookie and removes only the obsolete language query override", () => {
  const dom = fixture('<select data-language-select><option value="en">English</option><option value="de">Deutsch</option></select>', "https://bridge.test/login?lang=en&password_changed=1");
  let event;
  dom.window.document.addEventListener("mcb:languagechange", value => { event = value.detail; });
  setLanguage("de", { document: dom.window.document });
  assert.equal(dom.window.document.cookie, "mcb_language=de");
  assert.equal(new URL(dom.window.location.href).searchParams.get("lang"), null);
  assert.equal(new URL(dom.window.location.href).searchParams.get("password_changed"), "1");
  assert.equal(dom.window.document.querySelector("select").value, "de");
  assert.deepEqual(event, { language: "de", locale: "de-DE" });
  setLanguage("en", { document: dom.window.document, persist: false });
  dom.window.close();
});

test("blocked cookies do not prevent an in-page language change", () => {
  const dom = fixture('<span data-i18n="Copy">Copy</span>');
  Object.defineProperty(dom.window.document, "cookie", { get() { throw new Error("blocked"); }, set() { throw new Error("blocked"); } });
  assert.doesNotThrow(() => setLanguage("de", { document: dom.window.document }));
  assert.equal(dom.window.document.querySelector("span").textContent, "Kopieren");
  setLanguage("en", { document: dom.window.document, persist: false });
  dom.window.close();
});

test("catalog placeholders match and every statically annotated template label has a German translation", async () => {
  const catalog = JSON.parse(await readFile(new URL("../server/minicodebridge/static/locales/de.json", import.meta.url), "utf8"));
  const placeholders = value => [...new Set(value.match(/\{[A-Za-z][A-Za-z0-9_]*\}/g) || [])].sort();
  for (const [source, translated] of Object.entries(catalog)) assert.deepEqual(placeholders(translated), placeholders(source), source);
  for (const name of ["index.html", "login.html", "login-mfa.html", "security.html", "statistics.html"]) {
    const source = await readFile(new URL("../server/minicodebridge/templates/" + name, import.meta.url), "utf8");
    for (const match of source.matchAll(/data-i18n(?:-(?:title|aria-label|placeholder))?="([^"{}]+)"/g)) {
      const key = match[1].replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
      assert.ok(Object.hasOwn(catalog, key), `${name}: ${key}`);
    }
  }
});
