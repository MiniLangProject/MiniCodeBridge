import { automationInfo, automationList, automationOperation, AutomationContractError, supportsAutomations } from "./automation-data.mjs";
import { bindText, getLocale, message, t } from "./i18n.mjs";

const STATUS = { active: "Schedule enabled", paused: "Paused", done: "Completed" };
const OUTCOME = { fired: "Executed", late: "Executed late", skipped: "Skipped", disabled: "Disabled", failed: "Failed", expired: "Expired" };
const PAGE_SIZE = 50;
const POLL_MS = 30000;

function node(document, tag, className = "", text = "") {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}
function label(document, tag, key, params = {}, className = "") {
  const element = node(document, tag, className);
  bindText(element, key, params);
  return element;
}
function dateTime(value, zone) {
  if (value === undefined) return t("Not reported");
  try { return new Date(value).toLocaleString(getLocale(), { timeZone: zone, timeZoneName: "short" }); }
  catch { return new Date(value).toISOString(); }
}
function schedule(item) {
  const trigger = item.trigger;
  if (trigger.type === "event") return t("Event {event} · {server}", { event: trigger.event, server: trigger.server });
  if (trigger.type === "every") return t("Every {interval}", { interval: trigger.every });
  if (trigger.type === "cron") return t("Cron: {expression}", { expression: trigger.cron });
  return t("Once: {time}", { time: trigger.at });
}

/** Independent device selection; no workspace chat/project state is changed here. */
export function createAutomationsView({ relay, confirm = async () => false, document = globalThis.document }) {
  const root = document.getElementById("view-automations");
  const $ = id => root.querySelector("#" + id);
  const select = $("automations-device"), search = $("automations-search"), filter = $("automations-filter");
  const refresh = $("automations-refresh"), notice = $("automations-notice"), list = $("automations-list");
  const detail = $("automations-detail"), more = $("automations-more"), count = $("automations-count");
  const updated = $("automations-updated");
  const window = document.defaultView;
  let devices = [], deviceID = "", items = [], selectedID = "", shown = PAGE_SIZE;
  let active = false, destroyed = false, generation = 0, revision = 0, fresh = false, hasSnapshot = false;
  let lastLoaded = null, readAbort = new AbortController(), pendingList = null, pendingAction = null, timer = null;
  let currentNotice = null, noticeError = false;
  const listeners = [];
  const listen = (element, event, handler) => { element.addEventListener(event, handler); listeners.push(() => element.removeEventListener(event, handler)); };
  const selectedDevice = () => devices.find(device => device.id === deviceID);
  const visible = () => active && !destroyed && !document.hidden;
  const connected = () => selectedDevice()?.online === true;
  const eligible = () => visible() && connected() && supportsAutomations(selectedDevice()?.version);
  const current = token => eligible() && token.generation === generation && token.deviceID === deviceID;
  const stopTimer = () => { if (timer !== null) window.clearTimeout(timer); timer = null; };
  const schedulePoll = () => {
    stopTimer();
    if (eligible() && !pendingList && !pendingAction) timer = window.setTimeout(() => { timer = null; void load(); }, POLL_MS);
  };
  const announce = (key = null, error = false) => { currentNotice = key; noticeError = error; };

  function invalidate(clear = false) {
    generation++;
    revision++;
    readAbort.abort();
    readAbort = new AbortController();
    pendingList = null;
    pendingAction = null;
    fresh = false;
    stopTimer();
    if (clear) {
      items = [];
      selectedID = "";
      hasSnapshot = false;
      lastLoaded = null;
      shown = PAGE_SIZE;
      announce();
    }
  }

  function availabilityNotice() {
    if (!selectedDevice()) return "Choose a computer to see its automations.";
    if (!connected()) return "This computer is offline. Reconnect it to refresh or control automations.";
    if (!supportsAutomations(selectedDevice().version)) return "Update this computer's MiniCodeBridge connector to 0.1.4 or newer to use automations.";
    return null;
  }

  function errorMessage(error) {
    if (error instanceof AutomationContractError) return message(error.message);
    if (error?.status === 404 || error?.status === 405 || error?.status === 501) return message("Automations are not available in this OpenCode version. OpenCode 2 with the automation API is required.");
    if (error?.status === 403) return message("Automation access was denied. Check the local OpenCode automation setting and connector version.");
    if (error?.status === 401) return message("Your sign-in session has expired.");
    return message("Could not load automations: {error}", { error: error?.translation || message(error?.message || "Something went wrong.") });
  }

  function renderDevices() {
    select.replaceChildren(label(document, "option", "Select a computer"));
    select.firstChild.value = "";
    for (const device of devices) {
      const option = node(document, "option", "", device.online ? device.name : t("{name} · Offline", { name: device.name }));
      option.value = device.id;
      select.append(option);
    }
    select.value = deviceID;
  }

  function renderList() {
    const query = search.value.trim().toLocaleLowerCase(getLocale());
    const matches = items.filter(item => (!filter.value || item.status === filter.value)
      && (!query || `${item.name}\n${item.directory}`.toLocaleLowerCase(getLocale()).includes(query)));
    const previousFocus = document.activeElement?.closest?.("[data-automation-id]")?.dataset.automationId;
    const fragment = document.createDocumentFragment();
    for (const item of matches.slice(0, shown)) {
      const row = node(document, "li", "automation-row");
      const button = node(document, "button", "automation-select" + (item.id === selectedID ? " selected" : ""));
      button.type = "button";
      button.dataset.automationId = item.id;
      button.setAttribute("aria-pressed", String(item.id === selectedID));
      button.setAttribute("aria-controls", "automations-detail");
      button.append(node(document, "span", "automation-name", item.name || item.id));
      const badges = node(document, "span", "automation-badges");
      const badge = label(document, "span", STATUS[item.status], {}, "automation-status");
      badge.dataset.status = item.status;
      badges.append(badge);
      if (item.running) badges.append(label(document, "span", "Running now", {}, "automation-running"));
      button.append(badges, node(document, "span", "automation-directory", item.directory), node(document, "span", "automation-schedule", schedule(item)));
      button.addEventListener("click", () => {
        selectedID = item.id;
        render();
        $("automation-detail-title")?.focus({ preventScroll: true });
      });
      row.append(button);
      fragment.append(row);
    }
    if (!matches.length) {
      const key = !hasSnapshot ? "Refresh to load automations from this computer."
        : items.length ? "No automations match your filters."
          : fresh ? "No automations were reported by this computer." : "The automation list is not current. Refresh to check it.";
      fragment.append(label(document, "li", key, {}, "automation-empty muted"));
    }
    list.replaceChildren(fragment);
    list.classList.toggle("automation-stale", hasSnapshot && !fresh);
    more.hidden = matches.length <= shown;
    more.disabled = !visible();
    count.hidden = !items.length;
    bindText(count, "Showing {shown} of {total} automations", { shown: Math.min(shown, matches.length).toLocaleString(getLocale()), total: matches.length.toLocaleString(getLocale()) });
    if (previousFocus) [...list.querySelectorAll("[data-automation-id]")].find(button => button.dataset.automationId === previousFocus)?.focus({ preventScroll: true });
  }

  function renderDetail() {
    const item = items.find(value => value.id === selectedID);
    detail.hidden = !item;
    if (!item) {
      delete detail.dataset.detailId;
      detail.removeAttribute("aria-labelledby");
      detail.replaceChildren();
      return;
    }
    detail.dataset.detailId = item.id;
    const heading = node(document, "div", "automation-detail-heading");
    const title = node(document, "h2", "", item.name || item.id);
    title.id = "automation-detail-title";
    title.tabIndex = -1;
    detail.setAttribute("aria-labelledby", title.id);
    heading.append(title);
    if (item.status !== "done") {
      const action = item.status === "active" ? "pause" : "resume";
      const key = action === "pause" ? "Pause automation" : "Resume automation";
      const button = label(document, "button", key, {}, "button " + (action === "pause" ? "ghost" : "primary"));
      button.type = "button";
      button.id = "automation-control";
      button.dataset.action = action;
      button.disabled = !eligible() || !fresh || Boolean(pendingAction) || Boolean(pendingList);
      button.addEventListener("click", () => { void mutate(item.id, action); });
      heading.append(button);
    }
    const fields = node(document, "dl", "automation-facts");
    const field = (key, value) => fields.append(label(document, "dt", key), node(document, "dd", "", value));
    field("Scheduling status", t(STATUS[item.status]));
    if (item.running) field("Execution", t("Running now"));
    field("Schedule", schedule(item));
    field("Time zone", item.tz);
    field("Directory", item.directory);
    field("Next run", dateTime(item.nextDueAt, item.tz));
    field("Last run", dateTime(item.lastRunAt, item.tz));
    field("Run count", item.runCount.toLocaleString(getLocale()));
    if (item.expires !== undefined) field("Expires", dateTime(item.expires, item.tz));
    if (item.lastOutcome !== undefined) field("Last outcome", t(OUTCOME[item.lastOutcome]));
    if (item.sessionID) field("Creating conversation", item.sessionID);
    field("Project ID", item.projectID);
    field("Automation ID", item.id);
    field("Created", dateTime(item.time.created, item.tz));
    field("Last changed", dateTime(item.time.updated, item.tz));
    const action = item.action;
    if (action.type === "prompt") {
      field("Recipient", action.to.session || t("Subagent: {name}", { name: action.to.subagent }));
      if (action.to.model) field("Model", action.to.model);
    }
    const content = node(document, "section", "automation-source");
    const sourceKey = action.type === "prompt" ? "Prompt" : action.type === "code" ? "Code" : "Shell command";
    content.append(label(document, "h3", sourceKey), node(document, "pre", "automation-code", action.prompt ?? action.code ?? action.command));
    if (action.args !== undefined) content.append(label(document, "h3", "Action arguments"), node(document, "pre", "automation-code", JSON.stringify(action.args, null, 2)));
    if (item.trigger.args !== undefined) content.append(label(document, "h3", "Event arguments"), node(document, "pre", "automation-code", JSON.stringify(item.trigger.args, null, 2)));
    if (item.lastOutput !== undefined) content.append(label(document, "h3", "Last output"), node(document, "pre", "automation-code", item.lastOutput));
    detail.replaceChildren(heading, fields, content);
    for (const block of detail.querySelectorAll("pre")) block.tabIndex = 0;
    if (!fresh) detail.append(label(document, "p", "These are the last known values. Refresh successfully before changing scheduling.", {}, "automation-stale-note muted"));
    if (pendingAction) detail.append(label(document, "p", pendingAction.dispatched ? "Waiting for OpenCode to confirm the scheduling change…" : "Checking the automation in OpenCode…", {}, "muted"));
  }

  function render() {
    if (destroyed) return;
    const sameDetail = detail.dataset.detailId === selectedID;
    const focused = document.activeElement;
    const previousBlocks = [...detail.querySelectorAll("pre")];
    const blockFocus = previousBlocks.indexOf(focused);
    const focusedID = sameDetail && detail.contains(focused) ? focused?.id : "";
    const offsets = sameDetail ? previousBlocks.map(block => [block.scrollTop, block.scrollLeft]) : [];
    const unavailable = availabilityNotice();
    const text = unavailable || currentNotice || (pendingList ? "Loading automations…" : null);
    notice.hidden = !text;
    root.querySelector(".automations-layout").hidden = !items.length && Boolean(text);
    bindText(notice, text || "");
    notice.classList.toggle("notice-error", !unavailable && noticeError);
    refresh.disabled = !eligible() || Boolean(pendingList) || Boolean(pendingAction);
    search.disabled = !hasSnapshot;
    filter.disabled = !hasSnapshot;
    root.setAttribute("aria-busy", String(Boolean(pendingList || pendingAction)));
    updated.hidden = lastLoaded === null;
    if (lastLoaded !== null) bindText(updated, fresh ? "Updated {time}" : "Last successful refresh: {time}", { time: dateTime(lastLoaded) });
    renderList();
    renderDetail();
    if (sameDetail) {
      const blocks = [...detail.querySelectorAll("pre")];
      blocks.forEach((block, index) => {
        if (offsets[index]) [block.scrollTop, block.scrollLeft] = offsets[index];
      });
      if (focusedID || blockFocus >= 0) {
        const next = focusedID ? $(focusedID) : blocks[blockFocus];
        (next?.disabled ? $("automation-detail-title") : next)?.focus({ preventScroll: true });
      }
    }
  }

  function replaceItem(item) {
    const index = items.findIndex(value => value.id === item.id);
    if (index >= 0) items = items.map((value, at) => at === index ? item : value);
    else items = [...items, item];
  }

  function load() {
    if (!eligible()) { render(); return Promise.resolve(false); }
    if (pendingAction) return Promise.resolve(false);
    if (pendingList) return pendingList.promise;
    stopTimer();
    const token = { generation, deviceID, revision, promise: null };
    pendingList = token;
    announce();
    render();
    token.promise = (async () => {
      try {
        const payload = await relay(automationOperation("list"), { deviceID: token.deviceID, signal: readAbort.signal });
        if (!current(token) || token.revision !== revision || pendingList !== token) return false;
        const result = automationList(payload);
        items = result;
        hasSnapshot = true;
        fresh = true;
        lastLoaded = Date.now();
        if (!items.some(item => item.id === selectedID)) selectedID = items[0]?.id || "";
        announce();
        return true;
      } catch (error) {
        if (!current(token) || token.revision !== revision || pendingList !== token) return false;
        fresh = false;
        announce(errorMessage(error), true);
        return false;
      } finally {
        if (pendingList === token) {
          pendingList = null;
          render();
          schedulePoll();
        }
      }
    })();
    return token.promise;
  }

  async function mutate(id, action) {
    const item = items.find(value => value.id === id);
    const expected = action === "pause" ? "active" : "paused";
    if (!eligible() || !fresh || pendingAction || pendingList || !item || item.status !== expected) return;
    const restoreFocus = document.activeElement?.id === "automation-control";
    stopTimer();
    revision++;
    const token = { generation, deviceID, id, action, dispatched: false };
    pendingAction = token;
    announce();
    render();
    const valid = () => current(token) && pendingAction === token;
    const readDetail = async () => automationInfo(await relay(automationOperation("detail", { automationID: id }), { deviceID: token.deviceID, signal: readAbort.signal }), id);
    try {
      const before = await readDetail();
      if (!valid()) return;
      replaceItem(before);
      if (before.status !== expected) {
        announce("The automation's status changed in OpenCode. Its current state is shown.");
        return;
      }
      render();
      const description = action === "pause"
        ? message("Pause “{name}” on {computer}? Future runs stop. Work already started and prompts already queued may continue.", { name: before.name || before.id, computer: selectedDevice().name })
        : message("Resume “{name}” on {computer}? A missed one-time run or replayed event can execute immediately. Repeating schedules continue at their next slot.", { name: before.name || before.id, computer: selectedDevice().name });
      const approved = await confirm(action === "pause" ? "Pause automation?" : "Resume automation?", description, action === "pause" ? "Pause automation" : "Resume automation");
      if (!approved || !valid()) return;
      token.dispatched = true;
      render();
      const payload = await relay(automationOperation(action, { automationID: id }), { deviceID: token.deviceID, signal: readAbort.signal });
      if (!valid()) return;
      const after = automationInfo(payload, id);
      replaceItem(after);
      fresh = true;
      const wanted = action === "pause" ? "paused" : "active";
      announce(after.status === wanted
        ? message(action === "pause" ? "“{name}” is paused. Work already started may continue." : "Scheduling for “{name}” is enabled.", { name: after.name || after.id })
        : message("OpenCode reports “{name}” as {status}.", { name: after.name || after.id, status: message(STATUS[after.status]) }));
    } catch (error) {
      if (!valid()) return;
      fresh = false;
      if (!token.dispatched) {
        announce(errorMessage(error), true);
      } else {
        announce("The scheduling change could not be confirmed. Checking its current state without repeating the request…", true);
        render();
        // A possibly accepted write is never replayed. Exactly one read attempts to reconcile it.
        try {
          const observed = await readDetail();
          if (!valid()) return;
          replaceItem(observed);
          fresh = true;
          announce(message("The request result was not confirmed. OpenCode currently reports {status}. The request was not repeated.", { status: message(STATUS[observed.status]) }));
        } catch {
          if (!valid()) return;
          announce("The scheduling change could not be confirmed. The request was not repeated. Refresh successfully before trying again.", true);
        }
      }
    } finally {
      if (pendingAction === token) {
        pendingAction = null;
        render();
        if (restoreFocus && (document.activeElement === document.body || !document.activeElement?.isConnected)) {
          ($("automation-control") || $("automation-detail-title"))?.focus({ preventScroll: true });
        }
        schedulePoll();
      }
    }
  }

  function selectDevice(value) {
    if (deviceID === value) return;
    deviceID = devices.some(device => device.id === value) ? value : "";
    invalidate(true);
    renderDevices();
    render();
    if (eligible()) void load();
  }

  function setDevices(values, preferredID) {
    if (destroyed) return;
    const before = selectedDevice();
    devices = Array.isArray(values) ? values.filter(value => value && typeof value.id === "string" && !value.revoked).map(value => ({ id: value.id, name: typeof value.name === "string" ? value.name : value.id, online: value.online === true, version: value.version })) : [];
    const next = devices.find(device => device.id === deviceID)
      || devices.find(device => device.id === preferredID)
      || devices.find(device => device.online)
      || devices[0];
    const changed = deviceID !== (next?.id || "");
    deviceID = next?.id || "";
    const availabilityChanged = !changed && (before?.online !== next?.online || before?.version !== next?.version);
    if (changed || availabilityChanged) invalidate(changed);
    renderDevices();
    render();
    if ((changed || availabilityChanged) && eligible()) void load();
  }

  function setActive(value) {
    if (destroyed || active === Boolean(value)) return Promise.resolve(false);
    active = Boolean(value);
    invalidate();
    render();
    return eligible() ? load() : Promise.resolve(false);
  }

  listen(select, "change", () => selectDevice(select.value));
  listen(search, "input", () => { shown = PAGE_SIZE; renderList(); });
  listen(filter, "change", () => { shown = PAGE_SIZE; renderList(); });
  listen(refresh, "click", () => { void load(); });
  listen(more, "click", () => { shown += PAGE_SIZE; renderList(); });
  listen(document, "mcb:languagechange", () => { renderDevices(); render(); });
  listen(document, "visibilitychange", () => {
    if (!active || destroyed) return;
    invalidate();
    render();
    if (eligible()) void load();
  });
  renderDevices();
  render();
  return {
    setDevices, setActive, load,
    destroy() {
      if (destroyed) return;
      invalidate();
      active = false;
      destroyed = true;
      for (const remove of listeners) remove();
    },
  };
}
