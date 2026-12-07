/** Presentation-only workspace layout. Existing controls and their state move intact. */
import { bindText, t } from "./i18n.mjs";

export const COMPACT_MEDIA_QUERY = "(max-width: 1024px), (max-width: 1366px) and (pointer: coarse)";
const SIDEBAR_PREFERENCE = "mcb.sidebar.collapsed";
const VIEWPORT_PROPERTIES = ["--mcb-viewport-height", "--mcb-viewport-top"];

export function initializeWorkspaceLayout({ document = globalThis.document } = {}) {
  if (!document?.body || !document.defaultView) throw new TypeError("Workspace layout requires a browser document.");
  const window = document.defaultView;
  const byId = id => document.getElementById(id);
  const required = id => {
    const element = byId(id);
    if (!element) throw new TypeError(`Workspace layout is missing #${id}.`);
    return element;
  };
  const navigation = required("app-navigation");
  const sidebar = required("workspace-sidebar");
  const menuDialog = required("app-menu-dialog");
  const drawerDialog = required("workspace-drawer");
  const menuContent = required("app-menu-content");
  const drawerContent = required("workspace-drawer-content");
  const menuToggle = required("app-menu-toggle");
  const sidebarToggle = required("sidebar-toggle");
  const actionMenu = required("conversation-actions-menu");
  const actionToggle = required("conversation-actions-toggle");
  const composer = required("composer-form");
  const textarea = required("prompt-input");
  const conversationScroll = required("conversation-scroll");
  const modelStatus = required("model-status");
  const modelToggle = required("model-details-toggle");
  const rootStyle = document.documentElement.style;
  const media = window.matchMedia?.(COMPACT_MEDIA_QUERY);
  const viewport = window.visualViewport;
  const removers = [];
  const navigationAnchor = document.createComment("workspace navigation position");
  const sidebarAnchor = document.createComment("workspace sidebar position");
  navigation.before(navigationAnchor);
  sidebar.before(sidebarAnchor);
  const original = {
    layout: document.body.getAttribute("data-layout"),
    collapsed: document.body.classList.contains("sidebar-collapsed"),
    sidebarHidden: sidebar.hidden,
    height: textarea.style.height,
    overflow: textarea.style.overflowY,
    viewport: VIEWPORT_PROPERTIES.map(name => [name, rootStyle.getPropertyValue(name), rootStyle.getPropertyPriority(name)]),
  };
  let destroyed = false;
  let compact = null;
  let desktopCollapsed = false;
  let showModelDetails = false;
  let composerStamp = null;
  let resizeFrame = null;
  let view = "workspace";
  try { desktopCollapsed = window.localStorage.getItem(SIDEBAR_PREFERENCE) === "true"; } catch { /* Optional preference storage. */ }

  function listen(target, type, listener, options) {
    if (!target?.addEventListener) return;
    target.addEventListener(type, listener, options);
    removers.push(() => target.removeEventListener(type, listener, options));
  }

  function visible(element) {
    if (!element?.isConnected) return false;
    for (let ancestor = element; ancestor?.nodeType === 1; ancestor = ancestor.parentElement) {
      if (ancestor.hidden || ancestor.hasAttribute("inert")) return false;
      if (ancestor.localName === "dialog" && !ancestor.open) return false;
      if (ancestor.localName === "details" && !ancestor.open) {
        const summary = [...ancestor.children].find(child => child.localName === "summary");
        if (!summary?.contains(element)) return false;
      }
      const style = window.getComputedStyle(ancestor);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    }
    return true;
  }

  function focus(element) {
    if (!visible(element) || element.disabled || element.matches(":disabled")) return false;
    // A delayed close event from a different dialog must not move focus out of
    // a modal that has just opened. Native modality remains authoritative.
    const openDialogs = [...document.querySelectorAll("dialog[open]")];
    if (openDialogs.length && !openDialogs.at(-1).contains(element)) return false;
    if (!element.matches("a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=true]")) element.tabIndex = -1;
    element.focus({ preventScroll: true });
    return document.activeElement === element;
  }

  function viewHeading() {
    const section = byId(`view-${view}`);
    return (section && !section.hidden ? section.querySelector("h1, h2") : null)
      || document.querySelector("main > section:not([hidden]) h1") || byId("main-content");
  }

  function focusControl(idOrElement) {
    if (destroyed) return false;
    const element = typeof idOrElement === "string" ? byId(idOrElement) : idOrElement;
    if (element && focus(element)) return true;
    if (element && actionMenu.contains(element) && focus(actionToggle)) return true;
    if (element && (navigation.contains(element) || menuDialog.contains(element) || element === menuToggle)) {
      if (compact && focus(menuToggle)) return true;
      if (!compact && focus(navigation.querySelector('[aria-current="page"]') || navigation.querySelector("button, a[href]"))) return true;
    }
    if (element && (sidebar.contains(element) || drawerDialog.contains(element)) && focus(sidebarToggle)) return true;
    return focus(viewHeading());
  }

  function translatedAttribute(element, attribute, key) {
    element.setAttribute(`data-i18n-${attribute}`, key);
    element.setAttribute(attribute, t(key));
  }

  function updateControls() {
    const sidebarVisible = compact ? drawerDialog.open : !desktopCollapsed;
    sidebarToggle.setAttribute("aria-expanded", String(sidebarVisible));
    sidebarToggle.setAttribute("aria-controls", compact ? "workspace-drawer" : "workspace-sidebar");
    if (compact) sidebarToggle.setAttribute("aria-haspopup", "dialog");
    else sidebarToggle.removeAttribute("aria-haspopup");
    const sidebarLabel = sidebarVisible ? "Hide conversations" : "Show conversations";
    translatedAttribute(sidebarToggle, "aria-label", sidebarLabel);
    translatedAttribute(sidebarToggle, "title", sidebarLabel);
    bindText(sidebarToggle.querySelector(".sidebar-toggle-label"), sidebarLabel);
    menuToggle.setAttribute("aria-expanded", String(Boolean(compact && menuDialog.open)));
    const menuLabel = menuDialog.open ? "Close navigation" : "Open navigation";
    translatedAttribute(menuToggle, "aria-label", menuLabel);
    translatedAttribute(menuToggle, "title", menuLabel);
    actionToggle.setAttribute("aria-expanded", String(actionMenu.open));
  }

  function rememberScroll() {
    return {
      top: conversationScroll.scrollTop,
      pinned: conversationScroll.scrollHeight - conversationScroll.clientHeight - conversationScroll.scrollTop <= 48,
    };
  }

  function restoreScroll(saved) {
    conversationScroll.scrollTop = saved.pinned
      ? Math.max(0, conversationScroll.scrollHeight - conversationScroll.clientHeight)
      : saved.top;
  }

  function closeActions(restoreFocus = false) {
    if (!actionMenu.open) return false;
    const containedFocus = actionMenu.contains(document.activeElement);
    actionMenu.open = false;
    actionToggle.setAttribute("aria-expanded", "false");
    if (restoreFocus && containedFocus) focusControl(actionToggle);
    return true;
  }

  function closePanel(dialog, restoreFocus = true) {
    if (!dialog.open) return false;
    dialog.close();
    updateControls();
    if (restoreFocus) focusControl(dialog === menuDialog ? menuToggle : sidebarToggle);
    return true;
  }

  function closeTransientPanels({ restoreFocus = true } = {}) {
    const actions = closeActions(restoreFocus);
    const menu = closePanel(menuDialog, restoreFocus);
    const drawer = closePanel(drawerDialog, restoreFocus);
    return actions || menu || drawer;
  }

  function openPanel(dialog) {
    if (destroyed || !compact || dialog.open) return;
    closeTransientPanels({ restoreFocus: false });
    dialog.showModal();
    updateControls();
  }

  function applyViewport() {
    const usable = compact && viewport && viewport.scale === 1
      && Number.isFinite(viewport.height) && viewport.height > 0 && Number.isFinite(viewport.offsetTop);
    const height = usable ? `${viewport.height}px` : "";
    const top = usable ? `${Math.max(0, viewport.offsetTop)}px` : "";
    let changed = false;
    for (const [name, value] of [[VIEWPORT_PROPERTIES[0], height], [VIEWPORT_PROPERTIES[1], top]]) {
      if (rootStyle.getPropertyValue(name) === value) continue;
      changed = true;
      if (value) rootStyle.setProperty(name, value);
      else rootStyle.removeProperty(name);
    }
    return changed;
  }

  function refreshComposer(force = false) {
    if (destroyed) return;
    if (actionMenu.hidden) closeActions(false);
    if (!visible(composer)) { composerStamp = null; return; }
    const width = textarea.clientWidth;
    if (width <= 0) { composerStamp = null; return; }
    const stamp = [textarea.value, width, compact];
    if (!force && composerStamp && stamp.every((item, index) => item === composerStamp[index])) return;
    composerStamp = stamp;
    const saved = rememberScroll();
    const inputTop = textarea.scrollTop;
    const style = window.getComputedStyle(textarea);
    const number = value => Number.parseFloat(value) || 0;
    // CSS owns the min/max bounds, including viewport units. Measuring with
    // height:auto permits both growth and shrinkage without touching the draft.
    textarea.style.height = "auto";
    const height = style.boxSizing === "border-box"
      ? textarea.scrollHeight + number(style.borderTopWidth) + number(style.borderBottomWidth)
      : textarea.scrollHeight - number(style.paddingTop) - number(style.paddingBottom);
    textarea.style.height = `${Math.max(0, Math.ceil(height))}px`;
    textarea.style.overflowY = textarea.scrollHeight > textarea.clientHeight + 1 ? "auto" : "hidden";
    textarea.scrollTop = inputTop;
    restoreScroll(saved);
  }

  function refreshModelStatus() {
    if (destroyed) return;
    const important = modelStatus.classList.contains("model-error") || modelStatus.dataset.statusImportant === "true";
    const expanded = important || showModelDetails;
    const saved = rememberScroll();
    const containedFocus = modelStatus.contains(document.activeElement);
    modelStatus.hidden = !expanded;
    modelToggle.setAttribute("aria-expanded", String(expanded));
    // Keep the control operable so routine details can still be closed after
    // a temporary warning disappears. An important message cannot be hidden.
    restoreScroll(saved);
    if (!expanded && containedFocus) focusControl(modelToggle);
    refreshComposer();
  }

  function applyLayout() {
    if (destroyed) return;
    const nextCompact = Boolean(media?.matches);
    if (compact === nextCompact) return;
    const saved = rememberScroll();
    const active = document.activeElement;
    const movingFocus = navigation.contains(active) || sidebar.contains(active)
      || menuDialog.contains(active) || drawerDialog.contains(active) || active === menuToggle;
    closeTransientPanels({ restoreFocus: false });
    compact = nextCompact;
    document.body.dataset.layout = compact ? "compact" : "wide";
    document.body.classList.toggle("sidebar-collapsed", !compact && desktopCollapsed);
    sidebar.hidden = !compact && desktopCollapsed;
    if (compact) {
      menuContent.append(navigation);
      drawerContent.append(sidebar);
    } else {
      navigationAnchor.after(navigation);
      sidebarAnchor.after(sidebar);
    }
    applyViewport();
    updateControls();
    refreshComposer(true);
    restoreScroll(saved);
    if (movingFocus) focusControl(active);
  }

  function scheduleResize() {
    if (destroyed || resizeFrame !== null) return;
    const callback = () => {
      resizeFrame = null;
      if (destroyed) return;
      const saved = rememberScroll();
      applyLayout();
      applyViewport();
      refreshComposer(true);
      restoreScroll(saved);
    };
    resizeFrame = window.requestAnimationFrame ? window.requestAnimationFrame(callback) : window.setTimeout(callback, 0);
  }

  function finishNavigation(nextView) {
    if (destroyed) return;
    if (nextView) view = nextView;
    const hadPanel = menuDialog.open || drawerDialog.open;
    closeTransientPanels({ restoreFocus: false });
    if (hadPanel) focusControl(viewHeading());
    refreshComposer(true);
  }

  listen(sidebarToggle, "click", () => {
    if (compact) {
      if (drawerDialog.open) closePanel(drawerDialog);
      else openPanel(drawerDialog);
    } else {
      const saved = rememberScroll();
      desktopCollapsed = !desktopCollapsed;
      try { window.localStorage.setItem(SIDEBAR_PREFERENCE, String(desktopCollapsed)); } catch { /* Current-page choice still works. */ }
      sidebar.hidden = desktopCollapsed;
      document.body.classList.toggle("sidebar-collapsed", desktopCollapsed);
      updateControls();
      refreshComposer(true);
      restoreScroll(saved);
    }
  });
  listen(menuToggle, "click", () => {
    if (menuDialog.open) closePanel(menuDialog);
    else openPanel(menuDialog);
  });
  listen(byId("app-menu-close"), "click", () => closePanel(menuDialog));
  listen(byId("sidebar-close"), "click", () => closePanel(drawerDialog));
  for (const dialog of [menuDialog, drawerDialog]) {
    let backdropStart = null;
    const outside = event => {
      if (event.target !== dialog) return false;
      const bounds = dialog.getBoundingClientRect();
      return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
    };
    listen(dialog, "pointerdown", event => { backdropStart = outside(event); });
    listen(dialog, "click", event => {
      const dismiss = outside(event) && backdropStart !== false;
      backdropStart = null;
      if (dismiss) closePanel(dialog);
    });
    listen(dialog, "cancel", event => {
      if (event.cancelable) event.preventDefault();
      closePanel(dialog);
    });
    // Native close events are queued. They must never restore focus after the
    // app has already opened a password, pairing or confirmation dialog.
    listen(dialog, "close", updateControls);
  }
  listen(document, "click", event => {
    const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
    if (!target) return;
    if (target.closest("#account-button, #add-computer-sidebar, #add-computer-button, #empty-add-button")) {
      closeTransientPanels({ restoreFocus: false });
    } else if (actionMenu.open && target.closest("#conversation-actions-menu button")) {
      closeActions(true);
    } else if (actionMenu.open && !actionMenu.contains(target)) {
      closeActions(false);
    }
  }, true);
  listen(document, "keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || !actionMenu.open || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    closeActions(true);
  });
  listen(actionMenu, "toggle", () => actionToggle.setAttribute("aria-expanded", String(actionMenu.open)));
  listen(modelToggle, "click", () => {
    if (!modelStatus.classList.contains("model-error") && modelStatus.dataset.statusImportant !== "true") showModelDetails = !showModelDetails;
    refreshModelStatus();
  });
  listen(textarea, "input", () => refreshComposer());
  listen(document, "mcb:languagechange", () => { updateControls(); refreshComposer(true); });
  listen(window, "resize", scheduleResize);
  listen(window, "orientationchange", scheduleResize);
  listen(viewport, "resize", scheduleResize);
  listen(viewport, "scroll", scheduleResize);
  listen(window, "storage", event => {
    if (event.key !== SIDEBAR_PREFERENCE && event.key !== null) return;
    desktopCollapsed = event.newValue === "true";
    if (compact) return;
    const saved = rememberScroll();
    const active = document.activeElement;
    sidebar.hidden = desktopCollapsed;
    document.body.classList.toggle("sidebar-collapsed", desktopCollapsed);
    updateControls();
    refreshComposer(true);
    restoreScroll(saved);
    if (sidebar.contains(active) && desktopCollapsed) focusControl(sidebarToggle);
  });
  if (media?.addEventListener) listen(media, "change", applyLayout);
  else if (media?.addListener) {
    media.addListener(applyLayout);
    removers.push(() => media.removeListener(applyLayout));
  }

  applyLayout();
  refreshModelStatus();

  return {
    refreshComposer,
    refreshModelStatus,
    onViewChange: nextView => finishNavigation(nextView),
    onSessionChange: () => finishNavigation("workspace"),
    closeTransientPanels,
    focusControl,
    destroy() {
      if (destroyed) return;
      const active = document.activeElement;
      const movingFocus = menuDialog.contains(active) || drawerDialog.contains(active);
      closeTransientPanels({ restoreFocus: false });
      for (const remove of removers) remove();
      if (resizeFrame !== null) {
        if (window.cancelAnimationFrame) window.cancelAnimationFrame(resizeFrame);
        else window.clearTimeout(resizeFrame);
      }
      navigationAnchor.after(navigation);
      sidebarAnchor.after(sidebar);
      navigationAnchor.remove();
      sidebarAnchor.remove();
      if (original.layout === null) document.body.removeAttribute("data-layout");
      else document.body.setAttribute("data-layout", original.layout);
      document.body.classList.toggle("sidebar-collapsed", original.collapsed);
      sidebar.hidden = original.sidebarHidden;
      textarea.style.height = original.height;
      textarea.style.overflowY = original.overflow;
      for (const [name, value, priority] of original.viewport) {
        if (value) rootStyle.setProperty(name, value, priority);
        else rootStyle.removeProperty(name);
      }
      compact = false;
      if (movingFocus) focusControl(active);
      destroyed = true;
    },
  };
}
