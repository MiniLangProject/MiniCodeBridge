import { bindText, getLocale, message, t } from "./i18n.mjs";

const HOURS = new Set([1, 24, 168]);
const STATES = { busy: "Working", retry: "Retrying", running: "Running" };
const ERRORS = {
  cpu_warming_up: "CPU measurement is warming up.", cpu_unavailable: "Host CPU usage is unavailable.",
  cpu_scope_unsupported: "Host CPU measurement is not supported in this environment.", memory_unavailable: "Available RAM could not be measured.",
  opencode_unavailable: "OpenCode could not be reached for agent status.", opencode_unsupported: "This OpenCode version cannot provide monitoring data.",
  agents_invalid: "OpenCode returned an unsupported agent status response.", agents_partial: "Some agent details are unavailable.",
  agents_limit: "The active-agent list reached its display limit.", metadata_unavailable: "Some agent project information is unavailable.",
  v1_scope_incomplete: "OpenCode 1 cannot provide a complete computer-wide agent total.", volumes_unavailable: "Some active-agent volumes could not be measured.",
  volumes_limit: "The volume list reached its display limit.", volume_scope_unsupported: "Volume measurement is not supported in this environment.",
  monitor_rate_limited: "Monitoring is temporarily rate limited.",
};
const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const count = value => Number.isSafeInteger(value) && value >= 0;
const optionalCount = value => value === null || count(value);
const stamp = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 8640000000000;
const text = value => typeof value === "string";
const optionalText = value => value === null || text(value);
const bool = value => typeof value === "boolean";
const requireShape = condition => { if (!condition) throw new Error("The server returned an unsupported monitoring response."); };

export const monitoringBytes = value => {
  if (!count(value)) return t("Unavailable");
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  const power = value === 0 ? 0 : Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return (value / 1024 ** power).toLocaleString(getLocale(), { maximumFractionDigits: power ? 2 : 0 }) + " " + units[power];
};
const number = value => count(value) ? value.toLocaleString(getLocale()) : t("Unavailable");
const percent = value => count(value) && value <= 100 ? value.toLocaleString(getLocale()) + " %" : t("Unavailable");
const dateTime = value => stamp(value) ? new Date(value * 1000).toLocaleString(getLocale(), { timeZoneName: "short" }) : t("Not reported");
const basename = value => value?.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
function node(document, tag, className = "", value = "") { const element = document.createElement(tag); element.className = className; element.textContent = value; return element; }
function label(document, tag, key, params = {}, className = "") { const element = node(document, tag, className); bindText(element, key, params); return element; }

function measures(value) {
  requireShape(record(value) && optionalCount(value.cpu_percent) && (value.cpu_percent === null || value.cpu_percent <= 100));
  requireShape(optionalCount(value.memory_total_bytes) && optionalCount(value.memory_available_bytes) && optionalCount(value.agent_total));
  requireShape(value.memory_total_bytes === null || value.memory_available_bytes === null || value.memory_available_bytes <= value.memory_total_bytes);
  requireShape(bool(value.agents_available) && bool(value.agents_complete));
  requireShape(value.agents_available || (value.agent_total === null && !value.agents_complete));
}
function volumes(values, historical = false) {
  requireShape(Array.isArray(values) && values.length <= 8);
  const seen = new Set();
  for (const value of values) {
    requireShape(record(value) && text(value.id) && value.id.length > 0 && !seen.has(value.id));
    requireShape(text(value[historical ? "label" : "path"]) && count(value.total_bytes) && count(value.available_bytes) && value.available_bytes <= value.total_bytes);
    seen.add(value.id);
  }
}
/** Reject inconsistent responses before displaying any metric as a fresh observation. */
export function monitoringReport(value, deviceID, hours) {
  requireShape(record(value) && value.device_id === deviceID && value.hours === hours && HOURS.has(hours));
  requireShape(bool(value.supported) && bool(value.online) && bool(value.stale) && bool(value.capture_degraded));
  requireShape((value.received_at === null || stamp(value.received_at)) && value.retention_days === 7);
  if (value.sample !== null) {
    const sample = value.sample;
    measures(sample);
    requireShape(stamp(value.received_at) && Array.isArray(sample.agents) && sample.agents.length <= 128);
    const seen = new Set();
    for (const agent of sample.agents) {
      requireShape(record(agent) && text(agent.id) && agent.id.length > 0 && !seen.has(agent.id) && Object.hasOwn(STATES, agent.state));
      for (const field of ["project_id", "directory", "name", "parent_id"]) requireShape(optionalText(agent[field]));
      seen.add(agent.id);
    }
    requireShape(sample.agent_total === null || sample.agent_total >= sample.agents.length);
    requireShape(!sample.agents_complete || (sample.agents_available && sample.agent_total === sample.agents.length));
    requireShape(sample.agents_available || sample.agents.length === 0);
    volumes(sample.volumes);
    requireShape(Array.isArray(sample.errors) && sample.errors.length <= 16 && sample.errors.every(code => text(code) && Object.hasOwn(ERRORS, code)));
  }
  requireShape(Array.isArray(value.history) && value.history.length <= 1000);
  let previous = -1;
  for (const point of value.history) {
    measures(point);
    requireShape(stamp(point.timestamp) && point.timestamp > previous);
    previous = point.timestamp;
    requireShape(Array.isArray(point.project_counts) && point.project_counts.length <= 32);
    const seen = new Set();
    for (const project of point.project_counts) {
      requireShape(record(project) && text(project.id) && project.id.length > 0 && !seen.has(project.id) && optionalText(project.label) && bool(project.partial));
      requireShape(["total", "busy", "retry", "running"].every(key => count(project[key])) && project.total === project.busy + project.retry + project.running);
      seen.add(project.id);
    }
    volumes(point.volumes, true);
  }
  return value;
}

export function monitoringProjectValue(point, projectID, state = "") {
  const project = point.project_counts.find(value => value.id === projectID);
  if (project) return project[state || "total"];
  return point.agents_available && point.agents_complete && point.project_counts.every(value => !value.partial && value.id !== "other") ? 0 : null;
}
export const monitoringVolumeValue = (point, id) => point.volumes.find(value => value.id === id)?.available_bytes ?? null;

export function monitoringAgentValue(point, projectID = "", state = "") {
  if (projectID) return monitoringProjectValue(point, projectID, state);
  if (!state) return point.agent_total;
  if (!point.agents_available || (!point.agents_complete && !point.project_counts.length)) return null;
  return point.project_counts.reduce((total, project) => total + project[state], 0);
}

function stale(report, device, now = Date.now()) {
  const age = stamp(report?.received_at) ? now / 1000 - report.received_at : Infinity;
  return device?.online !== true || report?.online !== true || report?.supported !== true || report?.stale !== false || age < 0 || age >= 45;
}

/** Pure per-card rendering: no timers, listeners or global subscriptions per device. */
export function renderMonitoringSummary(device, { document = globalThis.document } = {}) {
  const summary = device?.monitoring;
  const root = node(document, "div", "monitor-summary");
  if (!record(summary) || summary.supported !== true) {
    root.append(label(document, "p", "Monitoring requires connector 0.1.4 or newer.", {}, "muted small"));
    return root;
  }
  const old = stale(summary, device);
  root.classList.toggle("monitor-stale", old);
  const fields = node(document, "dl", "monitor-summary-metrics");
  for (const [key, value] of [["Host CPU", percent(summary.cpu_percent)], ["Available RAM", monitoringBytes(summary.memory_available_bytes)], ["Active agents", summary.agents_available === true ? number(summary.agent_total) : t("Unavailable")]]) {
    const item = node(document, "div"); item.append(label(document, "dt", key), node(document, "dd", "", value)); fields.append(item);
  }
  root.append(fields);
  if (old) root.append(label(document, "p", "Last known values · not live", {}, "monitor-freshness"));
  else if (summary.agents_complete !== true) root.append(label(document, "p", "Agent details are incomplete.", {}, "monitor-freshness"));
  if (summary.capture_degraded === true) root.append(label(document, "p", "Monitoring history has recording gaps.", {}, "monitor-freshness"));
  return root;
}

/** Metric paths break at nulls and at missing reporting buckets; absent samples never become zero. */
export function monitoringSegments(points, getValue, gapSeconds, bucketSeconds = null) {
  const segments = []; let segment = [], last = null;
  for (const point of points) {
    const value = getValue(point);
    if (!count(value)) { if (segment.length) segments.push(segment); segment = []; last = null; continue; }
    if (last !== null && (point.timestamp - last > gapSeconds || (bucketSeconds && Math.floor(point.timestamp / bucketSeconds) - Math.floor(last / bucketSeconds) > 1))) { if (segment.length) segments.push(segment); segment = []; }
    segment.push({ point, value }); last = point.timestamp;
  }
  if (segment.length) segments.push(segment);
  return segments;
}

function chart(container, points, getValue, { title, format, hours, ceiling, partial = () => false }) {
  const document = container.ownerDocument;
  const svgNode = (tag, attrs = {}, value = "") => { const result = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [key, val] of Object.entries(attrs)) result.setAttribute(key, String(val)); result.textContent = value; return result; };
  const bucket = { 1: 60, 24: 300, 168: 900 }[hours];
  const segments = monitoringSegments(points, getValue, bucket * 2, bucket);
  if (!segments.length) { container.replaceChildren(label(document, "p", "No samples for this metric in the selected period.", {}, "monitor-empty muted")); return; }
  const svg = svgNode("svg", { viewBox: "0 0 560 200", role: "img", "aria-label": t(title) });
  svg.append(svgNode("title", {}, t(title)), svgNode("desc", {}, t("Recorded samples. Lines stop at missing values and reporting gaps. Exact recent values are available in the table.")));
  const first = points[0].timestamp, last = points.at(-1).timestamp;
  const max = Math.max(1, ceiling || 0, ...segments.flatMap(segment => segment.map(value => value.value)));
  const x = time => 70 + (time - first) / Math.max(1, last - first) * 470;
  const y = value => 155 - value / max * 135;
  for (const value of [0, max]) {
    svg.append(svgNode("line", { x1: 70, x2: 540, y1: y(value), y2: y(value), class: "monitor-gridline" }));
    svg.append(svgNode("text", { x: 61, y: y(value) + 4, "text-anchor": "end" }, format(value)));
  }
  for (const segment of segments) {
    if (segment.length > 1) svg.append(svgNode("path", { d: segment.map(({ point, value }, index) => `${index ? "L" : "M"}${x(point.timestamp).toFixed(2)},${y(value).toFixed(2)}`).join(" "), class: "monitor-series" }));
    for (const { point, value } of segment) {
      const dot = svgNode("circle", { cx: x(point.timestamp), cy: y(value), r: points.length > 200 ? 1.8 : 3, class: "monitor-sample" });
      dot.append(svgNode("title", {}, `${dateTime(point.timestamp)} · ${partial(point) ? "≥ " : ""}${format(value)}`)); svg.append(dot);
    }
  }
  const shortTime = time => new Date(time * 1000).toLocaleString(getLocale(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  svg.append(svgNode("text", { x: 70, y: 183 }, shortTime(first)), svgNode("text", { x: 540, y: 183, "text-anchor": "end" }, shortTime(last)));
  container.replaceChildren(svg);
}

export function createMonitoringView({ api, document = globalThis.document }) {
  const $ = id => document.getElementById(id);
  const window = document.defaultView;
  const deviceSelects = [$("monitoring-device"), $("monitoring-history-device")];
  const period = $("monitoring-hours"), projectSelect = $("monitoring-project"), stateSelect = $("monitoring-agent-state"), volumeSelect = $("monitoring-volume");
  let devices = [], deviceID = "", active = null, report = null, pending = null, generation = 0;
  let abort = new AbortController(), timer = null, expiry = null, destroyed = false, failed = false, notice = null, selectedProject = "", selectedVolume = "";
  const listeners = [];
  const listen = (element, name, handler) => { element.addEventListener(name, handler); listeners.push(() => element.removeEventListener(name, handler)); };
  const device = () => devices.find(value => value.id === deviceID);
  const visible = () => !destroyed && active !== null && !document.hidden;
  const wantedHours = () => active === "devices" ? 1 : Number(period.value);
  const clearTimers = () => { window.clearTimeout(timer); window.clearTimeout(expiry); timer = expiry = null; };
  const current = token => visible() && token.generation === generation && token.deviceID === deviceID && token.hours === wantedHours();
  const invalidate = clear => {
    generation++; abort.abort(); abort = new AbortController(); pending = null; clearTimers(); failed = true;
    if (clear) { report = null; notice = null; selectedProject = selectedVolume = ""; }
  };
  const schedule = () => {
    clearTimers();
    if (!visible() || !device()) return;
    timer = window.setTimeout(() => { timer = null; void load(); }, 15000);
    if (report && !stale(report, device())) expiry = window.setTimeout(() => { expiry = null; render(); }, Math.max(1, (report.received_at + 45) * 1000 - Date.now()));
  };
  function selectors() {
    const signature = JSON.stringify(devices.map(value => [value.id, value.name, value.online]));
    for (const select of deviceSelects) {
      if (select.dataset.options !== signature) {
        const placeholder = label(document, "option", "Select a computer"); placeholder.value = "";
        select.replaceChildren(placeholder, ...devices.map(value => { const option = node(document, "option", "", value.online ? value.name : t("{name} · Offline", { name: value.name })); option.value = value.id; return option; }));
        select.dataset.options = signature;
      }
      select.value = deviceID;
    }
  }
  function messageForView() {
    if (!device()) return "Choose a computer to see its monitoring data.";
    if (notice) return notice;
    if (pending && !report?.sample) return "Loading computer monitoring…";
    if (report?.supported === false) return "Monitoring requires connector 0.1.4 or newer.";
    if (!report?.sample) return "No monitoring sample has arrived from this computer yet.";
    if (failed || stale(report, device())) return "Last known values are shown. This computer is offline or its report is no longer current.";
    if (report.capture_degraded) return "Monitoring history has recording gaps.";
    if (pending) return "Loading computer monitoring…";
    return null;
  }
  function renderCurrent() {
    const container = $("monitoring-current-data");
    const opens = new Map([...container.querySelectorAll("details[data-project]")].map(element => [element.dataset.project, element.open]));
    const focusKey = document.activeElement?.dataset.monitorFocus;
    const scroll = $("view-devices").scrollTop;
    const sample = report?.sample;
    container.classList.toggle("monitor-stale", failed || stale(report, device()));
    if (!sample) { container.replaceChildren(); return; }
    const cards = node(document, "div", "monitor-metric-cards");
    const agentCount = sample.agent_total !== null ? number(sample.agent_total)
      : sample.agents_available ? t("At least {count}", { count: number(sample.agents.length) }) : t("Unavailable");
    for (const [key, value, extra] of [["Host CPU", percent(sample.cpu_percent), "CPU usage across this computer"], ["Available RAM", monitoringBytes(sample.memory_available_bytes), message("of {total} total RAM", { total: monitoringBytes(sample.memory_total_bytes) })], ["Active agents", agentCount, sample.agents_complete ? "All reported active agents, including child conversations" : "Agent details are incomplete."]]) {
      const card = node(document, "div", "monitor-metric-card"); const dl = node(document, "dl"); dl.append(label(document, "dt", key), node(document, "dd", "", value)); card.append(dl, label(document, "p", extra, {}, "muted small")); cards.append(card);
    }
    const projects = node(document, "section", "monitor-projects"); projects.append(label(document, "h3", "Active agents by project"));
    const groups = new Map();
    for (const agent of sample.agents) { const key = agent.project_id || agent.directory || "unknown"; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(agent); }
    if (!sample.agents_available) projects.append(label(document, "p", "Agent status is unavailable.", {}, "muted"));
    else if (!sample.agents.length) projects.append(label(document, "p", sample.agent_total === 0 ? "No active agents were reported." : "No agent details were reported.", {}, "muted"));
    else projects.append(label(document, "p", "Showing {shown} agent details; exact total: {total}.", { shown: number(sample.agents.length), total: number(sample.agent_total) }, "muted small"));
    for (const [key, agents] of groups) {
      const block = node(document, "details", "monitor-project"); block.dataset.project = key;
      block.open = opens.has(key) ? opens.get(key) : groups.size === 1;
      const summary = node(document, "summary", "", (basename(agents.find(agent => agent.directory)?.directory) || agents[0].project_id || t("Unknown project")) + " · " + number(agents.length));
      summary.dataset.monitorFocus = key;
      summary.tabIndex = 0;
      block.append(summary);
      const list = node(document, "ul", "monitor-agent-list");
      for (const agent of agents) {
        const item = node(document, "li", "monitor-agent");
        const heading = node(document, "div", "monitor-agent-heading"); heading.append(node(document, "strong", "", agent.name || agent.id), label(document, "span", STATES[agent.state], {}, "monitor-agent-state"));
        item.append(heading, node(document, "p", "muted small", agent.directory || t("Directory unavailable")), node(document, "p", "monitor-agent-id muted small", agent.id));
        if (agent.parent_id) item.append(label(document, "p", "Child of {id}", { id: agent.parent_id }, "muted small"));
        list.append(item);
      }
      block.append(list); projects.append(block);
    }
    const disks = node(document, "section", "monitor-volumes"); disks.append(label(document, "h3", "Free space on active-agent volumes"));
    if (!sample.volumes.length) disks.append(label(document, "p", "No volume samples were reported for active-agent directories.", {}, "muted"));
    for (const volume of sample.volumes) {
      const item = node(document, "div", "monitor-volume"); item.append(node(document, "strong", "", volume.path), label(document, "span", "{available} available of {total}", { available: monitoringBytes(volume.available_bytes), total: monitoringBytes(volume.total_bytes) })); disks.append(item);
    }
    const fragment = document.createDocumentFragment(); fragment.append(cards, projects, disks);
    if (sample.errors.length) {
      const problems = node(document, "ul", "monitor-diagnostics muted small"); for (const error of sample.errors) problems.append(label(document, "li", ERRORS[error])); fragment.append(problems);
    }
    container.replaceChildren(fragment);
    if (focusKey) [...container.querySelectorAll("[data-monitor-focus]")].find(element => element.dataset.monitorFocus === focusKey)?.focus({ preventScroll: true });
    $("view-devices").scrollTop = scroll;
  }
  function historyOptions(points) {
    const projects = new Map(), disks = new Map();
    for (const point of points) {
      for (const project of point.project_counts) projects.set(project.id, project.label || (project.id === "other" ? t("Other projects") : t("Unknown project")));
      for (const volume of point.volumes) disks.set(volume.id, volume.label);
    }
    const build = (select, entries, initial, selected) => {
      const signature = JSON.stringify([...entries]);
      if (select.dataset.options !== signature) {
        const choices = [...entries].map(([id, title]) => { const option = node(document, "option", "", title); option.value = id; return option; });
        if (initial) { const option = label(document, "option", initial); option.value = ""; choices.unshift(option); }
        select.replaceChildren(...choices); select.dataset.options = signature;
      }
      const next = entries.has(selected) ? selected : initial ? "" : entries.keys().next().value || "";
      select.value = next; select.disabled = !entries.size;
      return next;
    };
    selectedProject = build(projectSelect, projects, "All active agents", selectedProject);
    selectedVolume = build(volumeSelect, disks, null, selectedVolume);
  }
  function renderHistory() {
    const matchesPeriod = report?.hours === Number(period.value);
    const points = matchesPeriod ? report.history : [];
    if (matchesPeriod) historyOptions(points);
    else { projectSelect.disabled = true; volumeSelect.disabled = true; }
    const hours = Number(period.value);
    chart($("monitoring-cpu-chart"), points, point => point.cpu_percent, { title: "Host CPU", format: percent, hours, ceiling: 100 });
    chart($("monitoring-memory-chart"), points, point => point.memory_available_bytes, { title: "Available RAM", format: monitoringBytes, hours });
    const state = Object.hasOwn(STATES, stateSelect.value) ? stateSelect.value : "";
    const agentTitle = t(selectedProject ? "Observed active agents in project" : "Active agents") + (state ? " · " + t(STATES[state]) : "");
    chart($("monitoring-agents-chart"), points, point => monitoringAgentValue(point, selectedProject, state), { title: agentTitle, format: number, hours, partial: point => selectedProject ? point.project_counts.find(value => value.id === selectedProject)?.partial : Boolean(state && !point.agents_complete) });
    chart($("monitoring-volume-chart"), points, point => monitoringVolumeValue(point, selectedVolume), { title: "Available disk space", format: monitoringBytes, hours });
    const rows = document.createDocumentFragment();
    for (const point of points.slice(-60).reverse()) {
      const row = node(document, "tr"); const when = node(document, "th", "", dateTime(point.timestamp)); when.scope = "row";
      const projects = point.project_counts.map(value => `${value.label || t(value.id === "other" ? "Other projects" : "Unknown project")}: ${value.partial ? "≥ " : ""}${number(value.total)} (${t("Working")} ${number(value.busy)}, ${t("Retrying")} ${number(value.retry)}, ${t("Running")} ${number(value.running)})`).join("; ") || t("Not reported");
      const disks = point.volumes.map(value => `${value.label}: ${monitoringBytes(value.available_bytes)}`).join("; ") || t("Not reported");
      row.append(when, ...[percent(point.cpu_percent), monitoringBytes(point.memory_available_bytes), number(point.agent_total), projects, disks].map(value => node(document, "td", "", value))); rows.append(row);
    }
    $("monitoring-history-rows").replaceChildren(rows);
    bindText($("monitoring-history-count"), "Showing the latest {count} recorded samples. Missing values remain unavailable.", { count: number(Math.min(60, points.length)) });
    $("monitoring-history-data").classList.toggle("monitor-stale", failed);
  }
  function render() {
    if (destroyed) return;
    const key = messageForView();
    for (const id of ["monitoring-notice", "monitoring-history-notice"]) { const element = $(id); bindText(element, key || ""); element.hidden = !key; element.classList.toggle("notice-error", Boolean(notice)); }
    for (const id of ["monitoring-refresh", "monitoring-history-refresh"]) $(id).disabled = !device() || !visible() || Boolean(pending);
    for (const id of ["monitoring-updated", "monitoring-history-updated"]) {
      const element = $(id); element.hidden = !report?.received_at; if (report?.received_at) bindText(element, "Last report: {time}", { time: dateTime(report.received_at) });
    }
    $("monitoring-current").setAttribute("aria-busy", String(Boolean(pending && active === "devices")));
    $("monitoring-history").setAttribute("aria-busy", String(Boolean(pending && active === "statistics")));
    if (active === "devices") renderCurrent();
    if (active === "statistics") renderHistory();
  }
  function load() {
    if (!visible() || !device()) { render(); return Promise.resolve(false); }
    if (pending) return pending.promise;
    window.clearTimeout(timer); timer = null;
    const token = { generation, deviceID, hours: wantedHours(), promise: null };
    pending = token; notice = null; render();
    token.promise = (async () => {
      try {
        const value = await api(`/api/devices/${encodeURIComponent(token.deviceID)}/monitoring?hours=${token.hours}`, { signal: abort.signal });
        if (!current(token) || pending !== token) return false;
        report = monitoringReport(value, token.deviceID, token.hours); failed = false; notice = null; return true;
      } catch (error) {
        if (!current(token) || pending !== token) return false;
        failed = true;
        notice = error?.status === 404 ? "This computer is no longer available to your account."
          : message("Could not load monitoring: {error}", { error: error?.translation || message(error?.message || "Something went wrong.") });
        return false;
      } finally {
        if (pending === token) { pending = null; render(); schedule(); }
      }
    })();
    return token.promise;
  }
  function selectDevice(id) {
    if (destroyed || id === deviceID) return;
    if (!devices.some(value => value.id === id)) { selectors(); return; }
    deviceID = id; invalidate(true); selectors(); render(); if (visible()) void load();
  }
  function setDevices(values, preferredID) {
    if (destroyed) return;
    const before = device();
    devices = Array.isArray(values) ? values.filter(value => value && text(value.id) && !value.revoked).map(value => ({ id: value.id, name: text(value.name) ? value.name : value.id, online: value.online === true, version: value.version })) : [];
    const next = device() || devices.find(value => value.id === preferredID) || devices.find(value => value.online) || devices[0];
    const changed = deviceID !== (next?.id || ""), availability = before?.online !== next?.online || before?.version !== next?.version;
    deviceID = next?.id || "";
    if (changed || availability) invalidate(changed);
    selectors();
    if (changed || availability) { render(); if (visible()) void load(); }
  }
  function setActive(view) {
    const next = ["devices", "statistics"].includes(view) ? view : null;
    if (destroyed || active === next) return Promise.resolve(false);
    active = next; invalidate(false); render(); return visible() ? load() : Promise.resolve(false);
  }
  for (const select of deviceSelects) listen(select, "change", () => selectDevice(select.value));
  for (const id of ["monitoring-refresh", "monitoring-history-refresh"]) listen($(id), "click", () => { void load(); });
  listen(period, "change", () => { if (!HOURS.has(Number(period.value))) period.value = "24"; invalidate(false); render(); if (visible()) void load(); });
  listen(projectSelect, "change", () => { selectedProject = projectSelect.value; renderHistory(); });
  listen(stateSelect, "change", renderHistory);
  listen(volumeSelect, "change", () => { selectedVolume = volumeSelect.value; renderHistory(); });
  listen(document, "visibilitychange", () => { if (active === null) return; invalidate(false); render(); if (visible()) void load(); });
  listen(document, "mcb:languagechange", () => {
    for (const select of [...deviceSelects, projectSelect, volumeSelect]) delete select.dataset.options;
    selectors(); render();
  });
  selectors(); render();
  return { setDevices, setActive, selectDevice, load, destroy() { if (destroyed) return; invalidate(false); destroyed = true; active = null; for (const remove of listeners) remove(); } };
}
