/**
 * Read-only presentation descriptors for original OpenCode activity records.
 * No HTML/XML parsing, source mutation, command execution or external requests.
 */

const EMPTY = Object.freeze({});
const TOOL_TYPES = new Set(["tool", "tool-call", "tool-result", "tool_call", "tool_result"]);
const SHELL_TOOLS = new Set(["shell", "bash"]);
const MAX_RECORDS = 20000;
const MAX_PARTS = 100000;
const MAX_TEXT_PARTS = 4096;
const MAX_TEXT = 4 * 1024 * 1024;
const MAX_SUMMARY_TEXT = 256 * 1024;
const MAX_SUMMARY_LINES = 16384;
const MAX_SUMMARY_ROWS = 1000;
const ID = /^[A-Za-z0-9._:-]{1,256}$/;
const STATUS = /^[A-Za-z0-9_-]{1,64}$/;
const SUMMARY_HEADER = /^={3,}[ \t]+SUMMARY[ \t]+={3,}[ \t]*$/;
const SUMMARY_ROW = /^([A-Za-z0-9_.\/:@+\\-]{1,256})[ \t]+(PASS|FAIL|COMPILE_FAIL|RUN_FAIL|TIMEOUT|SKIP|SKIPPED)[ \t]*$/;
const CATEGORIES = Object.freeze({
  PASS: "passed", FAIL: "failed", COMPILE_FAIL: "failed", RUN_FAIL: "failed",
  TIMEOUT: "failed", SKIP: "skipped", SKIPPED: "skipped",
});
const indexes = new WeakMap();

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function boundedString(value, maximum = 256) {
  return typeof value === "string" && value.length > 0 && value.length <= maximum ? value : null;
}

function identifier(value) {
  return typeof value === "string" && ID.test(value) ? value : null;
}

function status(value) {
  return typeof value === "string" && STATUS.test(value) ? value : null;
}

function numericExit(metadata) {
  return Number.isSafeInteger(metadata?.exit) ? metadata.exit : null;
}

/** Return the actual metadata object, retaining unknown fields and identity. */
export function sourceInfo(record) {
  const source = object(record?.source);
  return object(source?.info) || source || EMPTY;
}

function sourceRole(record) {
  const source = sourceInfo(record);
  return boundedString(source.role, 64) || boundedString(source.type, 64);
}

function originalRecordID(record) {
  const id = identifier(sourceInfo(record).id);
  // Normalized IDs may be fallback labels, or callers may accidentally pair a
  // record with another source. Neither is evidence for a background job.
  return id && record?.id === id ? id : null;
}

function toolName(part) {
  return boundedString(part?.tool) || boundedString(part?.name) || boundedString(part?.toolID) || "Tool";
}

function textOutput(output) {
  if (typeof output === "string") return output;
  if (!Array.isArray(output) || output.length > MAX_TEXT_PARTS) return null;
  const texts = [];
  let length = 0;
  for (const item of output) {
    if (!object(item) || item.type !== "text" || typeof item.text !== "string") return null;
    length += item.text.length + (texts.length ? 2 : 0);
    if (length > MAX_TEXT) return null;
    texts.push(item.text);
  }
  // This is a readable text projection only. output/raw retain every original
  // content part; nontext parts are never silently dropped from this projection.
  return texts.join("\n\n");
}

function toolBase(part) {
  const raw = object(part) || EMPTY;
  const state = object(raw.state) || EMPTY;
  const metadata = object(state.metadata) || object(raw.metadata) || EMPTY;
  const output = state.output ?? state.content ?? raw.output ?? raw.result ?? null;
  const error = state.error ?? raw.error ?? metadata.error ?? null;
  const invocationStatus = status(state.status) || status(raw.status) || (error != null ? "failed" : "recorded");
  const name = toolName(raw);
  return {
    name, status: invocationStatus, invocationStatus,
    input: state.input ?? raw.input ?? raw.arguments ?? null,
    output, error, metadata, exit: numericExit(metadata), truncated: metadata.truncated === true,
    backgroundLaunch: SHELL_TOOLS.has(name) && invocationStatus === "completed"
      && metadata.status === "running" && identifier(metadata.shellID) !== null,
    backgroundResult: null, textOutput: textOutput(output), raw,
  };
}

function backgroundBase(record) {
  const raw = sourceInfo(record);
  const metadata = object(raw.metadata) || EMPTY;
  if (sourceRole(record) !== "synthetic" || metadata.source !== "shell") return null;
  const rawText = typeof raw.text === "string" ? raw.text : null;
  return {
    kind: "background", recordID: originalRecordID(record),
    jobID: identifier(metadata.jobID), shellID: identifier(metadata.shellID),
    state: status(metadata.state), exit: numericExit(metadata), truncated: metadata.truncated === true,
    metadata, command: null, output: null, rawText, raw: object(record.source) || raw, origin: null,
    pairing: "missing", extracted: false, summary: null,
  };
}

function extractOutput(text, metadata, command) {
  if (typeof text !== "string" || text.length > MAX_TEXT || typeof command !== "string" || command.length > MAX_TEXT) return null;
  const id = identifier(metadata.jobID) || identifier(metadata.shellID);
  const state = status(metadata.state);
  if (!id || !state) return null;
  // The producer embeds commands literally, including quotes, line breaks,
  // redirections and angle brackets. Match the known original command exactly
  // instead of trying to interpret that string as HTML or quoted attributes.
  const opening = `<background-result kind="shell" id="${id}" state="${state}" command="${command}">`;
  const closing = "</background-result>";
  for (const newline of ["\r\n", "\n"]) {
    const prefix = opening + newline;
    if (!text.startsWith(prefix)) continue;
    for (const trailing of ["", newline]) {
      const ending = closing + trailing;
      if (!text.endsWith(ending)) continue;
      const afterPrefix = text.slice(prefix.length, text.length - ending.length);
      if (!afterPrefix) return { output: "" };
      if (afterPrefix.endsWith(newline)) return { output: afterPrefix.slice(0, -newline.length) };
    }
  }
  return null;
}

function compatibleSessions(first, second) {
  const a = sourceInfo(first).sessionID;
  const b = sourceInfo(second).sessionID;
  return a == null || b == null || (typeof a === "string" && a === b);
}

function pairedBackground(record, base, origins, idCounts) {
  const result = { ...base };
  const metadata = base.metadata;
  const id = base.shellID || base.jobID;
  if (!base.recordID || !id || !base.state || typeof base.rawText !== "string"
      || (metadata.shellID != null && !base.shellID) || (metadata.jobID != null && !base.jobID)
      || (base.shellID && base.jobID && base.shellID !== base.jobID)) {
    result.pairing = "invalid";
    return result;
  }
  if (idCounts.get(base.recordID) !== 1) {
    result.pairing = "ambiguous";
    return result;
  }
  const candidates = origins.get(id) || [];
  if (!candidates.length) return result;
  if (candidates.length !== 1 || idCounts.get(candidates[0].recordID) !== 1) {
    result.pairing = "ambiguous";
    return result;
  }
  const origin = candidates[0];
  const originJob = origin.metadata.jobID;
  if (!compatibleSessions(record, origin.record) || (originJob != null && originJob !== id)) {
    result.pairing = "invalid";
    return result;
  }
  const extracted = extractOutput(base.rawText, metadata, origin.command);
  if (!extracted) {
    result.pairing = "invalid";
    return result;
  }
  result.command = origin.command;
  result.output = extracted.output;
  result.origin = { recordID: origin.recordID, partID: origin.partID, partIndex: origin.partIndex };
  result.pairing = "matched";
  result.extracted = true;
  result.summary = summarizeLog(result.output);
  return result;
}

/**
 * Index one conversation in its original chronological order. Only unique,
 * preceding native shell records can identify a result's original command.
 * The returned handle is opaque; callers must pass the same normalized records.
 */
export function buildActivityIndex(records) {
  const handle = Object.freeze({});
  const data = { backgrounds: new WeakMap(), results: new WeakMap(), limited: false };
  indexes.set(handle, data);
  if (!Array.isArray(records) || records.length > MAX_RECORDS) { data.limited = true; return handle; }
  const idCounts = new Map();
  let partCount = 0;
  for (const record of records) {
    const id = originalRecordID(record);
    if (id) idCounts.set(id, (idCounts.get(id) || 0) + 1);
    partCount += Array.isArray(record?.parts) ? record.parts.length : 0;
    if (partCount > MAX_PARTS) { data.limited = true; return handle; }
  }
  const origins = new Map();
  for (const record of records) {
    if (!object(record)) continue;
    const base = backgroundBase(record);
    if (base) {
      const descriptor = pairedBackground(record, base, origins, idCounts);
      data.backgrounds.set(record, descriptor);
      if (descriptor.extracted) {
        const origin = origins.get(descriptor.shellID || descriptor.jobID)[0];
        let results = data.results.get(origin.record);
        if (!results) { results = new WeakMap(); data.results.set(origin.record, results); }
        results.set(origin.part, {
          recordID: descriptor.recordID, state: descriptor.state,
          exit: descriptor.exit, truncated: descriptor.truncated,
        });
      }
    }
    const recordID = originalRecordID(record);
    if (sourceRole(record) !== "assistant" || !recordID || !Array.isArray(record.parts)) continue;
    record.parts.forEach((part, partIndex) => {
      if (!object(part) || !TOOL_TYPES.has(part.type) || toolName(part) !== "shell") return;
      const state = object(part.state) || EMPTY;
      const metadata = object(state.metadata) || EMPTY;
      const shellID = identifier(metadata.shellID);
      if (!shellID) return;
      const input = object(state.input);
      // Retain a candidate even if its command is absent or invalid: a second
      // origin with the same ID must make correlation ambiguous, not disappear.
      const candidate = {
        record, recordID, part, partID: identifier(part.id) || identifier(part.callID), partIndex,
        metadata, command: typeof input?.command === "string" ? input.command : null,
      };
      const prior = origins.get(shellID);
      if (!prior) origins.set(shellID, [candidate]);
      else if (prior.length < 2) prior.push(candidate); // Two suffice to establish ambiguity.
    });
  }
  return handle;
}

/** Null means this is not a native synthetic shell record, even if it quotes a tag. */
export function describeBackground(record, index) {
  const base = backgroundBase(record);
  if (!base) return null;
  const data = object(index) ? indexes.get(index) : null;
  const descriptor = object(record) ? data?.backgrounds.get(record) : null;
  if (descriptor) return { ...descriptor };
  return { ...base, pairing: data?.limited ? "invalid" : "missing" };
}

/** Preserve every source object; invocation completion and job state stay separate. */
export function describeTool(part, index, record) {
  const descriptor = toolBase(part);
  const data = object(index) ? indexes.get(index) : null;
  const result = object(record) && object(part) ? data?.results.get(record)?.get(part) : null;
  if (result) descriptor.backgroundResult = { ...result };
  return descriptor;
}

/**
 * Recognize only a bounded explicit SUMMARY table, not prose, code examples or
 * generic error words. Counts describe reported rows, never overall tool/test
 * success. ANSI color removal is a parsing projection; source text is untouched.
 */
export function summarizeLog(text) {
  if (typeof text !== "string" || !text || text.length > MAX_SUMMARY_TEXT) return null;
  const plain = text.replace(/\u001b\[[0-9;:]{0,128}m/g, "");
  const lines = plain.split(/\r?\n/, MAX_SUMMARY_LINES + 1);
  if (lines.length > MAX_SUMMARY_LINES) return null;
  let fence = null, header = -1;
  for (let index = 0; index < lines.length; index++) {
    const marker = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(lines[index]);
    if (marker) {
      if (!fence) fence = { character: marker[1][0], length: marker[1].length };
      else if (marker[1][0] === fence.character && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (!fence && SUMMARY_HEADER.test(lines[index])) {
      if (header !== -1) return null;
      header = index;
    }
  }
  if (header === -1) return null;
  const rows = [];
  let started = false;
  for (let index = header + 1; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) {
      if (started) break;
      continue;
    }
    if (/^={3,}[ \t]*$/.test(line) && started) break;
    const match = SUMMARY_ROW.exec(line);
    if (!match || rows.length >= MAX_SUMMARY_ROWS) return null;
    const category = CATEGORIES[match[2]];
    rows.push({ name: match[1], status: match[2], category, failed: category === "failed" });
    started = true;
  }
  if (!rows.length) return null;
  const counts = Object.fromEntries(Object.keys(CATEGORIES).map(name => [name, 0]));
  for (const row of rows) counts[row.status]++;
  return {
    source: "explicit-summary", scope: "reported-summary-rows", counts,
    total: rows.length, failureCount: rows.filter(row => row.failed).length, rows,
  };
}
