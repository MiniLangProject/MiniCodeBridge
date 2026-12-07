/** OpenCode 2's experimental automation contract, checked against official source on 2026-12-07. */
const BASE = "/api/experimental/automation";
const AUTOMATION_ID = /^aut_[A-Za-z0-9_-]{1,124}$/;
const SESSION_ID = /^ses[A-Za-z0-9_-]{0,125}$/;
const STATUSES = new Set(["active", "paused", "done"]);
const OUTCOMES = new Set(["fired", "late", "skipped", "disabled", "failed", "expired"]);
const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = value => typeof value === "string";
const nonempty = value => text(value) && value.length > 0;
const timestamp = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 8640000000000000;

export class AutomationContractError extends Error {
  constructor() {
    super("OpenCode returned an unsupported automation response. Update OpenCode and refresh.");
    this.name = "AutomationContractError";
  }
}
const requireValue = condition => { if (!condition) throw new AutomationContractError(); };

/** Versions are authenticated connector metadata, not the OpenCode service version. */
export function supportsAutomations(version) {
  const parts = typeof version === "string" && /^(\d+)\.(\d+)\.(\d+)(?:\+[A-Za-z0-9.-]+)?$/.exec(version);
  if (!parts) return false;
  const numbers = parts.slice(1).map(Number);
  return numbers.every(Number.isSafeInteger) && (numbers[0] > 0 || numbers[1] > 1 || (numbers[1] === 1 && numbers[2] >= 4));
}

/** Only the user-approved read and pause/resume operations can be constructed. */
export function automationOperation(action, options = {}) {
  if (!object(options)) throw new TypeError("Invalid automation request options.");
  if (action === "list") {
    if (Object.keys(options).some(key => key !== "directory" && key !== "sessionID")) throw new TypeError("Invalid automation request options.");
    const query = new URLSearchParams();
    if (options.directory !== undefined) {
      const directory = options.directory;
      if (!nonempty(directory) || !directory.trim() || /[\u0000-\u001f\u007f]/.test(directory) || new TextEncoder().encode(directory).length > 4096) throw new TypeError("Invalid automation directory.");
      query.set("directory", directory);
    }
    if (options.sessionID !== undefined) {
      if (!text(options.sessionID) || !SESSION_ID.test(options.sessionID)) throw new TypeError("Invalid automation session ID.");
      query.set("sessionID", options.sessionID);
    }
    return { method: "GET", path: BASE + (query.size ? "?" + query : ""), body: null };
  }
  if (!["detail", "pause", "resume"].includes(action)) throw new TypeError("This automation operation is not supported.");
  if (Object.keys(options).some(key => key !== "automationID") || !text(options.automationID) || !AUTOMATION_ID.test(options.automationID)) throw new TypeError("Invalid automation ID.");
  return { method: action === "detail" ? "GET" : "POST", path: BASE + "/" + options.automationID + (action === "detail" ? "" : "/" + action), body: null };
}

function jsonValue(value) {
  const pending = [[value, 0]];
  let count = 0;
  while (pending.length) {
    const [item, depth] = pending.pop();
    if (++count > 65536 || depth > 16) return false;
    if (item === null || typeof item === "boolean" || typeof item === "string") continue;
    if (typeof item === "number") { if (!Number.isFinite(item)) return false; continue; }
    if (!object(item) && !Array.isArray(item)) return false;
    const children = Object.values(item);
    if (children.length > 16384) return false;
    for (const child of children) pending.push([child, depth + 1]);
  }
  return true;
}

function triggerInfo(value) {
  requireValue(object(value));
  if (value.type === "event") {
    requireValue(nonempty(value.server) && nonempty(value.event));
    if (value.args !== undefined) requireValue(object(value.args) && jsonValue(value.args));
    return { type: "event", server: value.server, event: value.event, ...(value.args !== undefined ? { args: value.args } : {}) };
  }
  requireValue(["at", "every", "cron"].includes(value.type) && nonempty(value[value.type]));
  if (value.tz !== undefined) requireValue(nonempty(value.tz));
  return { type: value.type, [value.type]: value[value.type], ...(value.tz !== undefined ? { tz: value.tz } : {}) };
}

function actionInfo(value) {
  requireValue(object(value));
  if (value.type === "prompt") {
    requireValue(text(value.prompt) && object(value.to));
    let to;
    if (value.to.session !== undefined) {
      requireValue(text(value.to.session) && SESSION_ID.test(value.to.session) && value.to.subagent === undefined && value.to.model === undefined);
      to = { session: value.to.session };
    } else {
      requireValue(nonempty(value.to.subagent));
      if (value.to.model !== undefined) requireValue(text(value.to.model) && /^[^/#]+\/[^#]+(?:#[^#]+)?$/.test(value.to.model));
      to = { subagent: value.to.subagent, ...(value.to.model !== undefined ? { model: value.to.model } : {}) };
    }
    return { type: "prompt", prompt: value.prompt, to };
  }
  if (value.type === "code") {
    requireValue(text(value.code));
    if (value.args !== undefined) requireValue(jsonValue(value.args));
    return { type: "code", code: value.code, ...(value.args !== undefined ? { args: value.args } : {}) };
  }
  requireValue(value.type === "shell" && nonempty(value.command));
  return { type: "shell", command: value.command };
}

function info(value) {
  requireValue(object(value) && text(value.id) && AUTOMATION_ID.test(value.id));
  requireValue(text(value.name) && nonempty(value.projectID) && nonempty(value.directory) && nonempty(value.tz));
  requireValue(STATUSES.has(value.status) && Number.isSafeInteger(value.runCount) && value.runCount >= 0);
  requireValue(object(value.time) && timestamp(value.time.created) && timestamp(value.time.updated));
  const result = {
    id: value.id, name: value.name, projectID: value.projectID, directory: value.directory,
    trigger: triggerInfo(value.trigger), tz: value.tz, action: actionInfo(value.action),
    status: value.status, runCount: value.runCount,
    time: { created: value.time.created, updated: value.time.updated },
  };
  if (value.sessionID !== undefined) { requireValue(text(value.sessionID) && SESSION_ID.test(value.sessionID)); result.sessionID = value.sessionID; }
  for (const key of ["expires", "nextDueAt", "lastRunAt"]) {
    if (value[key] !== undefined) { requireValue(timestamp(value[key])); result[key] = value[key]; }
  }
  if (value.lastOutcome !== undefined) { requireValue(OUTCOMES.has(value.lastOutcome)); result.lastOutcome = value.lastOutcome; }
  if (value.lastOutput !== undefined) { requireValue(text(value.lastOutput)); result.lastOutput = value.lastOutput; }
  if (value.running !== undefined) { requireValue(typeof value.running === "boolean"); result.running = value.running; }
  if (value.state !== undefined) { requireValue(jsonValue(value.state)); result.state = value.state; }
  return result;
}

export function automationInfo(payload, expectedID) {
  requireValue(object(payload) && Object.hasOwn(payload, "data"));
  const result = info(payload.data);
  requireValue(expectedID === undefined || result.id === expectedID);
  return result;
}

export function automationList(payload) {
  requireValue(object(payload) && Array.isArray(payload.data) && payload.data.length <= 16384 && !payload.cursor?.next);
  const seen = new Set();
  return payload.data.map(value => {
    const result = info(value);
    requireValue(!seen.has(result.id));
    seen.add(result.id);
    return result;
  });
}
