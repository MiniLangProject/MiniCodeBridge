/**
 * Read-only measurements from OpenCode's reported token usage and timestamps.
 * V1/V2 timestamps here are Unix milliseconds, never browser polling times.
 * Output excludes reasoning in both contracts; generated tokens include both.
 * References: OpenCode schema/session-message.ts, schema/token-usage.ts,
 * util/session-turn.ts and the v1 Session.getUsage implementation (2026-12-07).
 */

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const stamp = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 8640000000000000 ? value : null;

function safeSum(values) {
  if (!values.length || values.some(value => value === null)) return null;
  const total = values.reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(total) ? total : null;
}

function timing(time) {
  if (!time || typeof time !== "object") return { durationMs: null, durationBasis: null };
  const fields = ["created", "firstToken", "streamed", "completed"];
  const values = Object.fromEntries(fields.map(field => [field, stamp(time[field])]));
  // An inconsistent timestamp is not a reason to silently claim another rate.
  if (fields.some(field => time[field] != null && values[field] === null)) return { durationMs: null, durationBasis: null };
  const supplied = fields.map(field => values[field]).filter(value => value !== null);
  if (supplied.some((value, index) => index > 0 && value < supplied[index - 1])) return { durationMs: null, durationBasis: null };
  let start, end, basis;
  if (values.streamed !== null) {
    start = values.firstToken ?? values.created;
    end = values.streamed;
    basis = values.firstToken !== null ? "stream" : "request";
  } else {
    start = values.created;
    end = values.completed;
    basis = "response";
  }
  const durationMs = start === null || end === null ? null : end - start;
  return durationMs !== null && durationMs > 0
    ? { durationMs, durationBasis: basis }
    : { durationMs: null, durationBasis: null };
}

/** Accept a raw V1/V2 message or a normalized messageInfo record. */
export function messageMetrics(record) {
  const source = record?.source || record;
  const info = source?.info || source;
  if (!info || (info.role || info.type || record?.role) !== "assistant") return null;
  const tokens = info.tokens && typeof info.tokens === "object" ? info.tokens : {};
  const outputTokens = count(tokens.output);
  const reasoningTokens = count(tokens.reasoning);
  const generatedTokens = safeSum([outputTokens, reasoningTokens]);
  const measured = timing(info.time);
  const completed = stamp(info.time?.completed) !== null;
  const streamed = stamp(info.time?.streamed) !== null;
  const pending = !completed && !streamed && info.error == null;
  const tokensPerSecond = generatedTokens !== null && generatedTokens > 0 && measured.durationMs !== null
    ? generatedTokens / (measured.durationMs / 1000) : null;
  return {
    messageID: typeof info.id === "string" ? info.id : typeof record.id === "string" ? record.id : null,
    outputTokens,
    reasoningTokens,
    generatedTokens,
    inputTokens: count(tokens.input),
    cacheReadTokens: count(tokens.cache?.read),
    cacheWriteTokens: count(tokens.cache?.write),
    ...measured,
    tokensPerSecond: Number.isFinite(tokensPerSecond) ? tokensPerSecond : null,
    pending,
    completed,
  };
}

/**
 * Sum each original assistant message once, keeping the latest supplied snapshot.
 * A grouped rate is weighted by measured duration, only when every response has
 * reported counts and a valid duration with the same basis. Partial totals are
 * explicitly accompanied by coverage and are never presented as complete usage.
 */
export function summarizeMetrics(records) {
  const byID = new Map();
  for (const [index, record] of records.entries()) {
    const metric = messageMetrics(record);
    if (metric) byID.set(metric.messageID === null ? Symbol(index) : metric.messageID, metric);
  }
  const responses = [...byID.values()];
  const reportedOutput = responses.filter(metric => metric.outputTokens !== null);
  const reportedReasoning = responses.filter(metric => metric.reasoningTokens !== null);
  const reportedGenerated = responses.filter(metric => metric.generatedTokens !== null);
  const allOutput = responses.length > 0 && reportedOutput.length === responses.length;
  const allReasoning = responses.length > 0 && reportedReasoning.length === responses.length;
  const allUsage = allOutput && allReasoning;
  const bases = new Set(responses.map(metric => metric.durationBasis));
  const timed = allUsage && !bases.has(null) && bases.size === 1 && responses.every(metric => !metric.pending);
  const durationMs = timed ? responses.reduce((sum, metric) => sum + metric.durationMs, 0) : null;
  const generatedTokens = safeSum(reportedGenerated.map(metric => metric.generatedTokens));
  const tokensPerSecond = timed && generatedTokens !== null && generatedTokens > 0 && Number.isFinite(durationMs) && durationMs > 0
    ? generatedTokens / (durationMs / 1000) : null;
  return {
    responseCount: responses.length,
    outputTokens: safeSum(reportedOutput.map(metric => metric.outputTokens)),
    reasoningTokens: safeSum(reportedReasoning.map(metric => metric.reasoningTokens)),
    generatedTokens,
    outputResponseCount: reportedOutput.length,
    reasoningResponseCount: reportedReasoning.length,
    usageResponseCount: reportedGenerated.length,
    pendingResponseCount: responses.filter(metric => metric.pending).length,
    allOutput,
    allReasoning,
    allUsage,
    durationMs: Number.isFinite(durationMs) ? durationMs : null,
    durationBasis: timed ? responses[0].durationBasis : null,
    tokensPerSecond: Number.isFinite(tokensPerSecond) ? tokensPerSecond : null,
    responses,
  };
}
