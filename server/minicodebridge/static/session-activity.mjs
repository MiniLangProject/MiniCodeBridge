import { t } from "./i18n.mjs";

const LABELS = Object.freeze({
  busy: "OpenCode is working",
  waiting: "OpenCode is waiting for your answer",
  retry: "OpenCode is retrying",
  idle: "OpenCode is idle",
  unknown: "Activity status unavailable",
});

/** Update only the badge, retaining its row, focus and original session title. */
export function updateSessionActivity(element, status) {
  if (!element) return element;
  const type = status && Object.hasOwn(LABELS, status.type) ? status.type : "unknown";
  const label = LABELS[type];
  element.classList.add("session-activity");
  element.dataset.activity = type;
  element.setAttribute("role", "img");
  element.dataset.i18nTitle = label;
  element.dataset.i18nAriaLabel = label;
  element.title = t(label);
  element.setAttribute("aria-label", t(label));
  return element;
}

/** Render authoritative activity only; unavailable/invalid status stays unknown. */
export function renderSessionActivity(status, { document = globalThis.document } = {}) {
  return updateSessionActivity(document.createElement("span"), status);
}
