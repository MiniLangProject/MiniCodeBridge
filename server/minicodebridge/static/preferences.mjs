import { applyTranslations, getLanguage, setLanguage } from "./i18n.mjs";

export function initializePreferences(document = globalThis.document) {
  applyTranslations(document);
  for (const select of document.querySelectorAll("[data-language-select]")) {
    select.value = getLanguage();
    select.addEventListener("change", () => setLanguage(select.value, { document }));
  }
  for (const form of document.querySelectorAll("[data-preferences-form]")) {
    form.addEventListener("submit", event => {
      event.preventDefault();
      setLanguage(form.querySelector("[data-language-select]").value, { document });
    });
  }
  const theme = document.defaultView?.MCBTheme;
  const updateTheme = () => {
    for (const select of document.querySelectorAll("[data-theme-select]")) select.value = theme?.getPreference() || "system";
  };
  updateTheme();
  for (const select of document.querySelectorAll("[data-theme-select]")) select.addEventListener("change", () => theme?.setPreference(select.value));
  document.addEventListener("mcb:themechange", updateTheme);
}

if (globalThis.document) initializePreferences();
