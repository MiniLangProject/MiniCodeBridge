/* Apply the saved appearance before styles paint. No network or inline styles. */
(function (window, document) {
  "use strict";
  // Loading this bootstrap twice must not replace another owner or add listeners.
  if (Object.prototype.hasOwnProperty.call(window, "MCBTheme")) return;

  const key = "mcb.theme";
  const allowed = new Set(["system", "light", "dark"]);
  // The chat palette is independent of light/dark: it colours your own turns
  // and the assistant's answers, so a conversation reads by role alone.
  const chatKey = "mcb.chat-colors";
  const chatSchemes = new Set(["standard", "blue", "violet", "amber", "contrast"]);
  const root = document.documentElement;
  let media = null;
  try { media = window.matchMedia("(prefers-color-scheme: dark)"); } catch { /* Older or restricted browser. */ }

  let preference = "system";
  let chatColors = "standard";
  try {
    const saved = window.localStorage.getItem(key);
    if (allowed.has(saved)) preference = saved;
    const savedChatColors = window.localStorage.getItem(chatKey);
    if (chatSchemes.has(savedChatColors)) chatColors = savedChatColors;
  } catch { /* Appearance still works for this page when storage is disabled. */ }

  const resolve = () => preference === "system" ? (media?.matches ? "dark" : "light") : preference;
  function apply() {
    const theme = resolve();
    const changed = root.dataset.theme !== theme || root.dataset.themePreference !== preference;
    root.dataset.theme = theme;
    root.dataset.themePreference = preference;
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = theme;
    if (changed) document.dispatchEvent(new window.CustomEvent("mcb:themechange", {
      detail: Object.freeze({ preference, theme }),
    }));
    return theme;
  }

  function applyChatColors() {
    const changed = root.dataset.chatColors !== chatColors;
    root.dataset.chatColors = chatColors;
    if (changed) document.dispatchEvent(new window.CustomEvent("mcb:chatcolorchange", {
      detail: Object.freeze({ preference: chatColors }),
    }));
    return chatColors;
  }

  const api = Object.freeze({
    getPreference: () => preference,
    getResolvedTheme: resolve,
    setPreference(value) {
      if (!allowed.has(value)) return false;
      preference = value;
      try { window.localStorage.setItem(key, value); } catch { /* Session-only fallback. */ }
      apply();
      return true;
    },
  });
  Object.defineProperty(window, "MCBTheme", { value: api, writable: false, configurable: false });

  const chatApi = Object.freeze({
    getPreference: () => chatColors,
    getSchemes: () => [...chatSchemes],
    setPreference(value) {
      if (!chatSchemes.has(value)) return false;
      chatColors = value;
      try { window.localStorage.setItem(chatKey, value); } catch { /* Session-only fallback. */ }
      applyChatColors();
      return true;
    },
  });
  Object.defineProperty(window, "MCBChatColors", { value: chatApi, writable: false, configurable: false });

  const followSystem = () => { if (preference === "system") apply(); };
  if (media?.addEventListener) media.addEventListener("change", followSystem);
  else if (media?.addListener) media.addListener(followSystem);

  window.addEventListener("storage", (event) => {
    if (event.key !== key && event.key !== chatKey && event.key !== null) return;
    // Ignore sessionStorage events and retain an in-page choice if storage is blocked.
    try { if (event.storageArea && event.storageArea !== window.localStorage) return; }
    catch { return; }
    if (event.key === chatKey) {
      chatColors = chatSchemes.has(event.newValue) ? event.newValue : "standard";
      applyChatColors();
      return;
    }
    preference = event.key === key && allowed.has(event.newValue) ? event.newValue : "system";
    apply();
    if (event.key === null) {
      chatColors = "standard";
      applyChatColors();
    }
  });
  apply();
  applyChatColors();
})(window, document);
