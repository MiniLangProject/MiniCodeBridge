import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createMonitoringView, renderMonitoringSummary, monitoringReport, monitoringProjectValue, monitoringAgentValue, monitoringVolumeValue, monitoringSegments } from "../server/minicodebridge/static/monitoring-view.mjs";
import { setLanguage } from "../server/minicodebridge/static/i18n.mjs";

const NOW = Math.floor(Date.now() / 1000);
const agent = (id = "ses_root", extra = {}) => ({ id, project_id: "prj_original", directory: "C:\\Work Files\\project", name: "Build coordinator", state: "busy", parent_id: null, ...extra });
const sample = (extra = {}) => ({ cpu_percent: 12, memory_total_bytes: 16 * 1024 ** 3, memory_available_bytes: 8 * 1024 ** 3, agents_available: true, agents_complete: true, agents: [agent()], agent_total: 1, volumes: [{ id: "volume_native", path: "C:\\", total_bytes: 512 * 1024 ** 3, available_bytes: 128 * 1024 ** 3 }], errors: [], ...extra });
const point = (timestamp = NOW, extra = {}) => ({ timestamp, cpu_percent: 12, memory_total_bytes: 16 * 1024 ** 3, memory_available_bytes: 8 * 1024 ** 3, agent_total: 1, agents_available: true, agents_complete: true, project_counts: [{ id: "hash_project", label: "project", total: 1, busy: 1, retry: 0, running: 0, partial: false }], volumes: [{ id: "hash_volume", label: "C:\\", total_bytes: 512 * 1024 ** 3, available_bytes: 128 * 1024 ** 3 }], ...extra });
const report = (id = "computer_a", hours = 24, extra = {}) => ({ device_id: id, hours, supported: true, online: true, stale: false, received_at: NOW, sample: sample(), history: [point(NOW - 300), point()], retention_days: 7, capture_degraded: false, ...extra });
const device = (id = "computer_a", extra = {}) => ({ id, name: "Computer " + id, version: "0.1.4", online: true, ...extra });
const reply = (url, extra = {}) => { const parsed = new URL(url, "https://bridge.test"); return report(parsed.pathname.split("/")[3], Number(parsed.searchParams.get("hours")), extra); };
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const index = readFileSync(new URL("../server/minicodebridge/templates/index.html", import.meta.url), "utf8");
const statistics = readFileSync(new URL("../server/minicodebridge/templates/statistics.html", import.meta.url), "utf8");
const template = index.replace("{% include 'statistics.html' %}", statistics).replace(/\{\{ _\("([^\"]*)"\) \}\}/g, "$1").replace(/\{\{[\s\S]*?\}\}/g, "").replace(/\{%[\s\S]*?%\}/g, "");
function fixture(transport = async url => reply(url)) {
  const dom = new JSDOM(template, { url: "https://bridge.test", pretendToBeVisual: true });
  const document = dom.window.document; setLanguage("en", { document, persist: false });
  const calls = [];
  const view = createMonitoringView({ document, api: (url, options) => { calls.push({ url, options }); return transport(url, options); } });
  return { dom, document, view, calls, $: id => document.getElementById(id), close() { view.destroy(); dom.window.close(); } };
}

test("monitoring adapters validate whole snapshots and reject inconsistent identity, metrics and partial counts", () => {
  assert.equal(monitoringReport(report(), "computer_a", 24).sample.cpu_percent, 12);
  for (const extra of [{ device_id: "another" }, { hours: 1 }, { online: "true" }, { received_at: "now" }, { history: [point(), point()] }, { sample: sample({ cpu_percent: 101 }) }, { sample: sample({ memory_available_bytes: 17 * 1024 ** 3 }) }, { sample: sample({ agents_complete: true, agent_total: null }) }, { sample: sample({ agents: [agent(), agent()] }) }, { sample: sample({ agents: [agent("ses_bad", { state: "idle" })] }) }]) {
    assert.throws(() => monitoringReport(report("computer_a", 24, extra), "computer_a", 24), /unsupported monitoring/);
  }
  const unknown = sample({ cpu_percent: null, memory_total_bytes: null, memory_available_bytes: null, agent_total: null, agents_available: false, agents_complete: false, agents: [], volumes: [] });
  assert.equal(monitoringReport(report("computer_a", 24, { sample: unknown }), "computer_a", 24).sample.agent_total, null);
});

test("project zeros require a complete snapshot; missing volumes and incomplete groups remain unknown", () => {
  assert.equal(monitoringProjectValue(point(), "hash_project"), 1);
  assert.equal(monitoringProjectValue(point(), "missing"), 0);
  assert.equal(monitoringProjectValue(point(NOW, { agents_complete: false }), "missing"), null);
  assert.equal(monitoringProjectValue(point(NOW, { project_counts: [{ id: "other", label: null, total: 1, busy: 1, retry: 0, running: 0, partial: true }] }), "missing"), null);
  assert.equal(monitoringVolumeValue(point(), "missing"), null);
  const full = point(NOW, { volumes: [{ id: "full", label: "/full", total_bytes: 100, available_bytes: 0 }] });
  assert.equal(monitoringVolumeValue(full, "full"), 100);
  assert.equal(monitoringAgentValue(point(), "", "busy"), 1);
  assert.equal(monitoringAgentValue(point(), "hash_project", "retry"), 0);
  assert.equal(monitoringAgentValue(point(NOW, { agents_complete: false, project_counts: [] }), "", "retry"), null);
});

test("chart segmentation retains genuine zero, breaks on null and never joins a long missing interval", () => {
  const values = [[0, 5], [60, 0], [120, null], [180, 7], [600, 9]].map(([timestamp, cpu_percent]) => ({ timestamp, cpu_percent }));
  const segments = monitoringSegments(values, value => value.cpu_percent, 120);
  assert.deepEqual(segments.map(segment => segment.map(entry => entry.value)), [[5, 0], [7], [9]]);
  const bucketEdges = [{ timestamp: 59, cpu_percent: 5 }, { timestamp: 120, cpu_percent: 7 }];
  assert.equal(monitoringSegments(bucketEdges, value => value.cpu_percent, 120, 60).length, 2, "a skipped minute is a gap even when edge timestamps differ by only 61 seconds");
});

test("device summaries treat offline data as stale even if its embedded summary says online", () => {
  const f = fixture();
  try {
    const metrics = { ...sample(), supported: true, online: true, stale: false, received_at: NOW, capture_degraded: false };
    const live = renderMonitoringSummary(device("computer_a", { monitoring: metrics }), { document: f.document });
    assert.match(live.textContent, /12 %/); assert.match(live.textContent, /8 GiB/); assert.equal(live.classList.contains("monitor-stale"), false);
    const offline = renderMonitoringSummary(device("computer_a", { online: false, monitoring: metrics }), { document: f.document });
    assert.equal(offline.classList.contains("monitor-stale"), true); assert.match(offline.textContent, /not live/);
    const unknown = renderMonitoringSummary(device("computer_a", { monitoring: { ...metrics, cpu_percent: null, memory_available_bytes: null, agent_total: null, agents_available: false } }), { document: f.document });
    assert.equal((unknown.textContent.match(/Unavailable/g) || []).length, 3);
  } finally { f.close(); }
});

test("scoped agent observations stay useful as lower bounds with compact project/state details", () => {
  const f = fixture();
  try {
    const projects = [
      { id: "one", label: '<img src=x onerror="bad()">', total: 2, busy: 1, retry: 1, running: 0, partial: true },
      { id: "two", label: "Other project", total: 1, busy: 0, retry: 0, running: 1, partial: true },
    ];
    const metrics = { supported: true, online: true, stale: false, received_at: NOW, cpu_percent: 37,
      memory_available_bytes: 12 * 1024 ** 3, agents_available: true, agents_complete: false,
      agent_total: null, agent_observed: 3, agent_projects: projects, errors: ["v1_scope_incomplete"] };
    const before = structuredClone(metrics);
    const root = renderMonitoringSummary(device("computer_a", { monitoring: metrics }), { document: f.document });
    assert.deepEqual([...root.querySelectorAll(".monitor-summary-metrics dd")].map(value => value.textContent), ["37 %", "12 GiB", "≥ 3"]);
    assert.equal(root.querySelector("details").open, false);
    assert.equal(root.querySelectorAll(".monitor-agent-projects > li").length, 2);
    assert.match(root.textContent, /Working: 1/); assert.match(root.textContent, /Retrying: 1/); assert.match(root.textContent, /Running: 1/);
    assert.match(root.textContent, /cannot provide a complete computer-wide agent total/);
    assert.match(root.textContent, /observed minimums/);
    assert.equal(root.querySelectorAll("img,script").length, 0);
    assert.equal(root.querySelector(".monitor-agent-project-heading strong").textContent, projects[0].label);
    assert.deepEqual(metrics, before, "displaying a lower bound never changes the unknown source total");
    const known = renderMonitoringSummary(device("computer_a", { monitoring: { ...metrics, agent_total: 7 } }), { document: f.document });
    assert.equal(known.querySelector(".monitor-summary-metrics div:last-child dd").textContent, "7");
    const empty = renderMonitoringSummary(device("computer_a", { monitoring: { ...metrics, agent_observed: 0, agent_projects: [] } }), { document: f.document });
    assert.equal(empty.querySelector(".monitor-summary-metrics div:last-child dd").textContent, "≥ 0");
    assert.match(empty.textContent, /No active agents were observed in the checked projects/);
    f.document.body.append(root);
    setLanguage("de", { document: f.document, persist: false });
    assert.equal(root.querySelector("summary").textContent, "Aktive Agenten nach Projekt");
    assert.match(root.textContent, /Arbeitet: 1/); assert.match(root.textContent, /Erneuter Versuch: 1/);
    assert.match(root.textContent, /beobachtete Mindestwerte/);
    assert.equal(root.querySelector(".monitor-agent-project-heading strong").textContent, projects[0].label);
  } finally { f.close(); }
});

test("agent collection diagnostics distinguish unsupported, unreachable and invalid responses without exposing raw errors", () => {
  const f = fixture();
  try {
    const messages = new Set();
    for (const code of ["opencode_unsupported", "opencode_unavailable", "agents_invalid"]) {
      const root = renderMonitoringSummary(device("computer_a", { monitoring: { supported: true, online: true, stale: false, received_at: NOW,
        cpu_percent: 37, memory_available_bytes: 12 * 1024 ** 3, agents_available: false, agents_complete: false,
        agent_total: null, agent_observed: null, agent_projects: [], errors: [code, "private upstream credential"] } }), { document: f.document });
      assert.equal(root.querySelector(".monitor-summary-metrics div:last-child dd").textContent, "Unavailable");
      assert.doesNotMatch(root.textContent, /private upstream credential/);
      assert.equal(root.querySelector("details"), null);
      if (code === "opencode_unsupported") assert.match(root.textContent, /API could not be recognized\. Update the connector and check the local OpenCode address/);
      messages.add(root.querySelector(".monitor-agent-diagnostic").textContent);
    }
    assert.equal(messages.size, 3);
  } finally { f.close(); }
});

test("history retains scoped lower bounds, legacy project counts and unknown samples without inventing exact zero", async () => {
  const partial = { agent_total: null, agents_complete: false, project_counts: [{ id: "hash_project", label: "project", total: 2, busy: 1, retry: 1, running: 0, partial: true }] };
  const legacy = point(NOW - 600, partial);
  assert.equal(monitoringAgentValue(legacy), 2);
  const values = [legacy, point(NOW - 300, { ...partial, agent_observed: 0, project_counts: [] }),
    point(NOW, { ...partial, agents_available: false, agent_observed: null, project_counts: [] })];
  const f = fixture(async url => reply(url, { history: values }));
  try {
    f.view.setDevices([device()]); await f.view.setActive("statistics");
    assert.equal(f.$("monitoring-agents-chart").querySelectorAll("circle").length, 2);
    assert.deepEqual([...f.$("monitoring-agents-chart").querySelectorAll("circle title")].map(value => value.textContent.split(" · ").at(-1)), ["≥ 2", "≥ 0"]);
    assert.deepEqual([...f.$("monitoring-history-rows").children].map(row => row.children[3].textContent), ["Unavailable", "≥ 0", "≥ 2"]);
    assert.equal(values[0].agent_total, null);
    assert.throws(() => monitoringReport(reply("/api/devices/computer_a/monitoring?hours=24", { history: [point(NOW, { agent_observed: 2 })] }), "computer_a", 24), /unsupported monitoring/);
  } finally { f.close(); }
});

test("computer overview uses card summaries without a detail panel, selector or detail request", async () => {
  const f = fixture();
  try {
    f.view.setDevices([device(), device("revoked", { revoked: true })]);
    await f.view.setActive("devices"); await f.view.load();
    assert.equal(f.$("monitoring-current"), null);
    assert.equal(f.$("monitoring-device"), null);
    assert.equal(f.calls.length, 0);
    assert.equal(f.$("monitoring-history-device").querySelector('[value="revoked"]'), null);
    await f.view.setActive("statistics");
    assert.equal(f.calls.length, 1);
    assert.match(f.calls[0].url, /computer_a\/monitoring\?hours=24$/);
    await f.view.setActive("devices"); await f.view.load();
    assert.equal(f.calls.length, 1, "returning to cards suspends history polling");
  } finally { f.close(); }
});

test("history has independent project and volume series, exact recent measurements, and no invented points", async () => {
  const values = [
    point(NOW - 1200),
    point(NOW - 900, { cpu_percent: null, memory_available_bytes: null, agents_complete: false, agent_total: null, project_counts: [], volumes: [] }),
    point(NOW - 600, { project_counts: [{ id: "hash_project", label: "project", total: 1, busy: 1, retry: 0, running: 0, partial: true }], agents_complete: false }),
    point(NOW, { agent_total: 0, project_counts: [], volumes: [] }),
  ];
  const f = fixture(async url => reply(url, { history: values }));
  try {
    f.view.setDevices([device()]); await f.view.setActive("statistics");
    assert.match(f.calls[0].url, /hours=24$/);
    assert.equal(f.$("monitoring-cpu-chart").querySelectorAll("circle").length, 3);
    assert.equal(f.$("monitoring-volume-chart").querySelectorAll("circle").length, 2);
    assert.equal(f.$("monitoring-history-rows").children.length, 4);
    assert.match(f.$("monitoring-history-rows").textContent, /Unavailable/);
    f.$("monitoring-project").value = "hash_project"; f.$("monitoring-project").dispatchEvent(new f.dom.window.Event("change"));
    assert.equal(f.$("monitoring-agents-chart").querySelectorAll("circle").length, 3);
    assert.match(f.$("monitoring-agents-chart").textContent, /≥ 1/);
    assert.equal(f.$("monitoring-volume-chart").querySelector("svg").getAttribute("aria-label"), "Used disk space");
    assert.equal(f.$("monitoring-project").value, "hash_project");
    const requestCount = f.calls.length;
    f.$("monitoring-agent-state").value = "retry"; f.$("monitoring-agent-state").dispatchEvent(new f.dom.window.Event("change"));
    assert.equal(f.calls.length, requestCount, "changing state is a local chart projection");
    assert.match(f.$("monitoring-agents-chart").querySelector("svg").getAttribute("aria-label"), /Retrying/);
    assert.match(f.$("monitoring-history-rows").textContent, /Working 1, Retrying 0, Running 0/);
    await f.view.load();
    assert.equal(f.$("monitoring-project").value, "hash_project");
    assert.equal(f.$("monitoring-agent-state").value, "retry");
  } finally { f.close(); }
});

test("resource history shows used capacity from each sample, with gaps and matching exact measurements", async () => {
  const GiB = 1024 ** 3;
  const disk = (id, total, available) => ({ id, label: "/" + id, total_bytes: total * GiB, available_bytes: available * GiB });
  const values = [
    point(NOW - 1800, { memory_total_bytes: 16 * GiB, memory_available_bytes: 12 * GiB, volumes: [disk("disk_a", 512, 128), disk("disk_b", 64, 16)] }),
    point(NOW - 1500, { memory_available_bytes: null, volumes: [] }),
    point(NOW - 1200, { memory_total_bytes: null, memory_available_bytes: 4 * GiB, volumes: [] }),
    point(NOW - 900, { memory_total_bytes: 16 * GiB, memory_available_bytes: 16 * GiB, volumes: [disk("disk_a", 512, 512)] }),
    point(NOW - 600, { memory_total_bytes: 32 * GiB, memory_available_bytes: 8 * GiB, volumes: [disk("disk_a", 1024, 256), disk("disk_b", 128, 32)] }),
    point(NOW - 300, { memory_total_bytes: 32 * GiB, memory_available_bytes: 0, volumes: [disk("disk_a", 1024, 0)] }),
    point(NOW, { memory_total_bytes: 64 * GiB, memory_available_bytes: 64 * GiB, volumes: [disk("disk_a", 0, 0)] }),
  ];
  const before = structuredClone(values);
  const f = fixture(async url => reply(url, { history: values }));
  const tips = id => [...f.$(id).querySelectorAll("circle title")].map(value => value.textContent.split(" · ").at(-1));
  const axis = id => [...f.$(id).querySelectorAll("svg > text")].slice(0, 2).map(value => value.textContent);
  try {
    f.view.setDevices([device()]); await f.view.setActive("statistics");
    assert.equal(f.$("monitoring-memory-title").textContent, "Used RAM");
    assert.equal(f.$("monitoring-volume-title").textContent, "Used disk space");
    assert.equal(f.$("monitoring-memory-chart").querySelector("svg").getAttribute("aria-label"), "Used RAM");
    assert.deepEqual(tips("monitoring-memory-chart"), ["4 GiB", "0 B", "24 GiB", "32 GiB", "0 B"]);
    assert.deepEqual(tips("monitoring-volume-chart"), ["384 GiB", "0 B", "768 GiB", "1 TiB", "0 B"]);
    assert.deepEqual(axis("monitoring-memory-chart"), ["0 B", "64 GiB"]);
    assert.deepEqual(axis("monitoring-volume-chart"), ["0 B", "1 TiB"]);
    assert.equal(f.$("monitoring-memory-chart").querySelectorAll("path").length, 1, "missing capacities break the line");
    const rows = [...f.$("monitoring-history-rows").children];
    assert.deepEqual(rows.map(row => row.children[2].textContent), ["0 B", "32 GiB", "24 GiB", "0 B", "Unavailable", "Unavailable", "4 GiB"]);
    assert.deepEqual(rows.map(row => row.children[5].textContent), ["/disk_a: 0 B", "/disk_a: 1 TiB", "/disk_a: 768 GiB; /disk_b: 96 GiB", "/disk_a: 0 B", "Not reported", "Not reported", "/disk_a: 384 GiB; /disk_b: 48 GiB"]);
    const headers = f.$("monitoring-history-rows").closest("table").querySelectorAll("thead th");
    assert.equal(headers[2].textContent, "Used RAM"); assert.equal(headers[5].textContent, "Used disk space");
    f.$("monitoring-volume").value = "disk_b"; f.$("monitoring-volume").dispatchEvent(new f.dom.window.Event("change"));
    assert.deepEqual(tips("monitoring-volume-chart"), ["48 GiB", "96 GiB"]);
    assert.deepEqual(axis("monitoring-volume-chart"), ["0 B", "128 GiB"], "the selected drive determines its capacity scale");
    assert.equal(f.$("monitoring-volume-chart").querySelectorAll("path").length, 0, "absent drives remain gaps");
    assert.equal(f.calls.length, 1, "usage is derived locally from existing history");
    assert.deepEqual(values, before, "usage rendering preserves source telemetry");
  } finally { f.close(); }
});

test("history keeps its own computer choice without following workspace preference updates", async () => {
  const f = fixture();
  try {
    f.view.setDevices([device(), device("computer_b")], "computer_a"); await f.view.setActive("statistics");
    f.view.selectDevice("computer_b"); await f.view.load();
    assert.equal(f.$("monitoring-history-device").value, "computer_b");
    f.view.setDevices([device(), device("computer_b")], "computer_a");
    assert.equal(f.$("monitoring-history-device").value, "computer_b");
    await f.view.setActive("statistics"); assert.match(f.calls.at(-1).url, /computer_b\/monitoring\?hours=24$/);
    f.view.selectDevice("not_owned"); assert.equal(f.$("monitoring-history-device").value, "computer_b");
    assert.equal(f.calls.some(call => call.url.includes("not_owned")), false);
  } finally { f.close(); }
});

test("late scope responses and suspended-view responses cannot replace the newly selected computer", async () => {
  const a = deferred(), b = deferred();
  const f = fixture(url => url.includes("computer_a") ? a.promise : b.promise);
  try {
    f.view.setDevices([device(), device("computer_b")]); const first = f.view.setActive("statistics");
    f.view.selectDevice("computer_b"); const second = f.view.load();
    assert.equal(f.calls[0].options.signal.aborted, true);
    b.resolve(report("computer_b", 24, { sample: sample({ cpu_percent: 67 }), history: [point(NOW, { cpu_percent: 67 })] })); await second;
    a.resolve(report("computer_a", 24, { sample: sample({ cpu_percent: 3 }), history: [point(NOW, { cpu_percent: 3 })] })); await first;
    assert.match(f.$("monitoring-history-data").textContent, /67 %/); assert.doesNotMatch(f.$("monitoring-history-data").textContent, /3 %/);
    const count = f.calls.length; await f.view.setActive(null); await f.view.load(); assert.equal(f.calls.length, count);
  } finally { f.close(); }
});

test("revoked history selection cancels its request and a late response cannot restore its metrics", async () => {
  const pending = deferred();
  const f = fixture(() => pending.promise);
  try {
    f.view.setDevices([device()]); const loading = f.view.setActive("statistics");
    f.view.setDevices([device("computer_a", { revoked: true })]);
    assert.equal(f.calls[0].options.signal.aborted, true);
    assert.equal(f.$("monitoring-history-device").value, "");
    assert.equal(f.$("monitoring-history-device").querySelector('[value="computer_a"]'), null);
    pending.resolve(report("computer_a", 24, { history: [point(NOW, { cpu_percent: 99 })] }));
    await loading;
    assert.equal(f.$("monitoring-cpu-chart").querySelector("svg"), null);
    assert.doesNotMatch(f.$("monitoring-history-data").textContent, /99 %/);
    assert.equal(f.calls.length, 1);
  } finally { f.close(); }
});

test("errors and malformed responses retain last-known values as stale instead of claiming zero or empty", async () => {
  let mode = "good";
  const f = fixture(async url => { if (mode === "error") throw new Error("temporarily unavailable"); if (mode === "bad") return reply(url, { device_id: "other" }); return reply(url); });
  try {
    f.view.setDevices([device()]); await f.view.setActive("statistics");
    for (const next of ["error", "bad"]) {
      mode = next; await f.view.load();
      assert.match(f.$("monitoring-history-data").textContent, /12 %/);
      assert.equal(f.$("monitoring-history-data").classList.contains("monitor-stale"), true);
      assert.equal(f.$("monitoring-history-notice").hidden, false);
    }
    mode = "good"; await f.view.load(); assert.equal(f.$("monitoring-history-data").classList.contains("monitor-stale"), false);
    f.view.setDevices([device("computer_a", { online: false })]); await f.view.load();
    assert.equal(f.$("monitoring-history-data").classList.contains("monitor-stale"), true);
    assert.match(f.$("monitoring-history-notice").textContent, /offline|no longer current/);
  } finally { f.close(); }
});

test("monitoring expiry remains armed during a slow poll and hidden views cancel requests and timers", async t => {
  let now = NOW * 1000; t.mock.method(Date, "now", () => now);
  const pending = deferred(); let reads = 0;
  const f = fixture(async url => ++reads === 1 ? reply(url) : pending.promise);
  const timers = new Map(); let serial = 0;
  f.dom.window.setTimeout = (fn, delay) => { const id = ++serial; timers.set(id, { fn, delay }); return id; };
  f.dom.window.clearTimeout = id => timers.delete(id);
  try {
    f.view.setDevices([device()]); await f.view.load(); assert.equal(reads, 0);
    await f.view.setActive("statistics");
    const [pollID, poll] = [...timers].find(([, timer]) => timer.delay === 15000);
    assert.ok(poll); now += 15000; timers.delete(pollID); poll.fn(); await flush();
    const [expiryID, expiry] = [...timers].find(([, timer]) => timer.delay === 45000);
    assert.ok(expiry, "a pending request cannot cancel the last sample's expiry");
    now += 31000; timers.delete(expiryID); expiry.fn();
    assert.equal(f.$("monitoring-history-data").classList.contains("monitor-stale"), true);
    Object.defineProperty(f.document, "hidden", { configurable: true, value: true }); f.document.dispatchEvent(new f.dom.window.Event("visibilitychange"));
    assert.equal(timers.size, 0); assert.equal(f.calls.at(-1).options.signal.aborted, true);
    pending.resolve(report("computer_a", 24, { sample: sample({ cpu_percent: 99 }), history: [point(NOW, { cpu_percent: 99 })] })); await flush();
    assert.doesNotMatch(f.$("monitoring-history-data").textContent, /99 %/);
  } finally { f.close(); }
});

test("German history labels update without translating project labels or volume paths", async () => {
  const f = fixture(async url => reply(url, { history: [point(NOW, { project_counts: [{ id: "hash_project", label: "Working", total: 1, busy: 1, retry: 0, running: 0, partial: false }] })] }));
  try {
    f.view.setDevices([device()]); await f.view.setActive("statistics");
    setLanguage("de", { document: f.document, persist: false });
    assert.equal(f.$("monitoring-memory-title").textContent, "Belegter RAM");
    assert.equal(f.$("monitoring-volume-title").textContent, "Belegter Speicherplatz");
    assert.equal(f.$("monitoring-memory-chart").querySelector("svg").getAttribute("aria-label"), "Belegter RAM");
    assert.equal(f.$("monitoring-volume-chart").querySelector("svg").getAttribute("aria-label"), "Belegter Speicherplatz");
    assert.equal(f.$("monitoring-project").querySelector('[value="hash_project"]').textContent, "Working");
    assert.match(f.$("monitoring-history-rows").textContent, /C:\\/);
    assert.equal(f.calls.length, 1);
    setLanguage("en", { document: f.document, persist: false });
  } finally { f.close(); }
});
