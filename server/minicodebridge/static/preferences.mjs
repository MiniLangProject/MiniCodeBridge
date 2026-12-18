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
  // The chat palette only affects chat turns; it is offered where chats exist.
  const chatColors = document.defaultView?.MCBChatColors;
  const updateChatColors = () => {
    for (const select of document.querySelectorAll("[data-chat-select]")) select.value = chatColors?.getPreference() || "standard";
  };
  updateChatColors();
  for (const select of document.querySelectorAll("[data-chat-select]")) select.addEventListener("change", () => chatColors?.setPreference(select.value));
  document.addEventListener("mcb:chatcolorchange", updateChatColors);
}

if (globalThis.document) initializePreferences();
