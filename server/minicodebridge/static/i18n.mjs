/** Explicit UI translations. Conversation content and model/tool names stay original. */
import german from "./locales/de.json" with { type: "json" };

const STORAGE_KEY = "mcb.language";
const COOKIE_NAME = "mcb_language";
const valid = value => value === "de" || value === "en";
const reverse = new Map(Object.entries(german).map(([source, translated]) => [translated, source]));

function initialLanguage() {
  try {
    const requested = new URL(globalThis.document?.location.href).searchParams.get("lang");
    if (valid(requested)) return requested;
  } catch { /* A non-browser importer has no request URL. */ }
  try {
    const cookie = globalThis.document?.cookie.split(";").map(part => part.trim()).find(part => part.startsWith(COOKIE_NAME + "="))?.slice(COOKIE_NAME.length + 1);
    if (valid(cookie)) return cookie;
  } catch { /* Cookie access can be blocked independently of local storage. */ }
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (valid(saved)) return saved;
  } catch { /* Preferences still work when browser storage is unavailable. */ }
  const rendered = globalThis.document?.documentElement.lang;
  if (valid(rendered)) return rendered;
  return /^de(?:-|$)/i.test(globalThis.navigator?.language || "") ? "de" : "en";
}

let language = initialLanguage();
export const getLanguage = () => language;
export const getLocale = () => language === "de" ? "de-DE" : "en-GB";

export function t(source, params = {}) {
  const key = String(source ?? "");
  const template = language === "de" && Object.hasOwn(german, key) ? german[key] : key;
  return template.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (match, name) => {
    if (!Object.hasOwn(params, name)) return match;
    const value = params[name];
    return value && typeof value === "object" && typeof value.key === "string" ? t(value.key, value.params) : String(value);
  });
}

/** Deferred labels keep current notices/dialogs translatable after a language switch. */
export const message = (key, params = {}) => ({ key, params });

export function bindText(element, source, params = {}) {
  if (!element) return;
  const key = source && typeof source === "object" && typeof source.key === "string" ? source.key : reverse.get(String(source ?? "")) || String(source ?? "");
  const values = source && typeof source === "object" && typeof source.key === "string" ? source.params : params;
  element.dataset.i18n = key;
  element.dataset.i18nParams = JSON.stringify(values || {});
  element.textContent = t(key, values || {});
}

function paramsFor(element) {
  try { return JSON.parse(element.dataset.i18nParams || "{}"); } catch { return {}; }
}

export function applyTranslations(root = globalThis.document) {
  if (!root?.querySelectorAll) return;
  for (const element of root.querySelectorAll("[data-i18n]")) element.textContent = t(element.dataset.i18n, paramsFor(element));
  for (const attribute of ["title", "aria-label", "placeholder"]) {
    for (const element of root.querySelectorAll(`[data-i18n-${attribute}]`)) {
      element.setAttribute(attribute, t(element.getAttribute(`data-i18n-${attribute}`)));
    }
  }
  for (const select of root.querySelectorAll("[data-language-select]")) select.value = language;
  const document = root.ownerDocument || root;
  if (document.documentElement) document.documentElement.lang = language;
}

export function setLanguage(value, { persist = true, document = globalThis.document } = {}) {
  if (!valid(value)) return false;
  const changed = language !== value;
  language = value;
  if (persist) {
    try { globalThis.localStorage?.setItem(STORAGE_KEY, value); } catch { /* Optional preference storage. */ }
    try {
      if (document) document.cookie = COOKIE_NAME + "=" + value + "; Path=/; Max-Age=31536000; SameSite=Lax" + (document.location?.protocol === "https:" ? "; Secure" : "");
    } catch { /* In-page language switching also works with cookies disabled. */ }
  }
  try {
    // The no-JavaScript login selector uses ?lang=. Once JavaScript handles a
    // choice, remove that old override so a reload follows the saved language.
    const url = new URL(document.location.href);
    if (url.searchParams.has("lang")) {
      url.searchParams.delete("lang");
      document.defaultView.history.replaceState(document.defaultView.history.state, "", url);
    }
  } catch { /* Embedded documents may not expose same-origin history. */ }
  applyTranslations(document);
  if (changed && document?.defaultView) document.dispatchEvent(new document.defaultView.CustomEvent("mcb:languagechange", { detail: { language: value, locale: getLocale() } }));
  return true;
}

if (globalThis.window?.addEventListener) {
  window.addEventListener("storage", event => {
    if (event.key === STORAGE_KEY && valid(event.newValue)) setLanguage(event.newValue, { persist: false });
  });
}
