import test from "node:test";
import assert from "node:assert/strict";
import { messageMetrics, summarizeMetrics } from "../server/minicodebridge/static/metrics.mjs";
import { messageInfo } from "../server/minicodebridge/static/opencode.mjs";

const usage = (output = 80, reasoning = 20) => ({input: 2000, output, reasoning, cache: {read: 10000, write: 200}});
const modern = (id = "a", fields = {}) => ({id, type: "assistant", content: [], tokens: usage(), time: {created: 1000, firstToken: 2000, streamed: 4000, completed: 14000}, ...fields});

test("v2 rates use reported output plus reasoning and provider stream time before tool settlement", () => {
  const record = modern();
  const before = JSON.stringify(record);
  const metric = messageMetrics(messageInfo(record));
  assert.equal(metric.outputTokens, 80);
  assert.equal(metric.reasoningTokens, 20);
  assert.equal(metric.generatedTokens, 100);
  assert.equal(metric.durationMs, 2000);
  assert.equal(metric.durationBasis, "stream");
  assert.equal(metric.tokensPerSecond, 50);
  assert.equal(metric.inputTokens, 2000);
  assert.equal(metric.cacheReadTokens, 10000);
  assert.equal(metric.completed, true);
  assert.equal(metric.pending, false);
  assert.equal(JSON.stringify(record), before);
});

test("older v2 timestamps include first-token latency only in a clearly identified request average", () => {
  const metric = messageMetrics(modern("old", {time: {created: 1000, streamed: 5000, completed: 20000}}));
  assert.equal(metric.durationBasis, "request");
  assert.equal(metric.durationMs, 4000);
  assert.equal(metric.tokensPerSecond, 25);
});

test("legacy info/parts use message usage once and label their entire response duration", () => {
  const record = {info: {id: "v1", role: "assistant", tokens: usage(), time: {created: 1000, completed: 6000}}, parts: [{type: "step-finish", tokens: usage()}]};
  assert.deepEqual(messageMetrics(record), messageMetrics(messageInfo(record)));
  const metric = messageMetrics(record);
  assert.equal(metric.durationBasis, "response");
  assert.equal(metric.tokensPerSecond, 20);
  assert.equal(summarizeMetrics([record]).generatedTokens, 100, "step-finish usage is not added a second time");
});

test("missing fields and live initial zero counters do not invent a rate or a completed answer", () => {
  const running = messageMetrics(modern("running", {tokens: usage(0, 0), time: {created: 1000}}));
  assert.equal(running.pending, true);
  assert.equal(running.tokensPerSecond, null);
  const missing = messageMetrics(modern("missing", {tokens: undefined}));
  assert.equal(missing.outputTokens, null);
  assert.equal(missing.generatedTokens, null);
  assert.equal(missing.tokensPerSecond, null);
  const partial = messageMetrics(modern("partial", {tokens: {output: 100}}));
  assert.equal(partial.outputTokens, 100);
  assert.equal(partial.reasoningTokens, null);
  assert.equal(partial.tokensPerSecond, null);
  assert.equal(messageMetrics({type: "user", tokens: usage()}), null);
});

test("invalid counts, unsafe sums and impossible or zero timing intervals are unavailable", () => {
  for (const value of [-1, NaN, Infinity, "100", 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(messageMetrics(modern("bad", {tokens: usage(value)})).outputTokens, null);
  }
  for (const time of [
    {created: 1000, firstToken: 2000, streamed: 2000, completed: 5000},
    {created: 1000, firstToken: 500, streamed: 2000},
    {created: 1000, firstToken: 2000, streamed: 3000, completed: 2500},
    {created: "1000", streamed: 3000},
    {created: 1000, completed: Infinity},
    {},
  ]) assert.equal(messageMetrics(modern("bad-time", {time})).tokensPerSecond, null);
  assert.equal(messageMetrics(modern("huge", {tokens: usage(Number.MAX_SAFE_INTEGER, 1)})).generatedTokens, null);
});

test("per-response and grouped rates weight exact durations, excluding input/cache and duplicate snapshots", () => {
  const first = modern("a", {tokens: usage(80, 20)});
  const second = modern("b", {tokens: usage(160, 40), time: {created: 5000, firstToken: 6000, streamed: 10000, completed: 11000}});
  const oldSnapshot = modern("a", {tokens: usage(1, 0)});
  const total = summarizeMetrics([oldSnapshot, {type: "idle"}, first, second]);
  assert.equal(total.responseCount, 2);
  assert.equal(total.outputTokens, 240);
  assert.equal(total.reasoningTokens, 60);
  assert.equal(total.generatedTokens, 300);
  assert.equal(total.durationMs, 6000);
  assert.equal(total.tokensPerSecond, 50);
  assert.equal(total.allUsage, true);
  assert.deepEqual(total.responses.map(item => item.messageID), ["a", "b"]);
});

test("partial grouped usage includes coverage and never yields a misleading total speed", () => {
  const total = summarizeMetrics([modern("reported"), modern("unknown", {tokens: undefined}), modern("live", {tokens: undefined, time: {created: 15000}})]);
  assert.equal(total.outputTokens, 80);
  assert.equal(total.outputResponseCount, 1);
  assert.equal(total.responseCount, 3);
  assert.equal(total.pendingResponseCount, 1);
  assert.equal(total.allOutput, false);
  assert.equal(total.allUsage, false);
  assert.equal(total.tokensPerSecond, null);
  const mixed = summarizeMetrics([modern("new"), modern("old", {time: {created: 1000, completed: 6000}})]);
  assert.equal(mixed.tokensPerSecond, null);
  assert.equal(mixed.responses[0].tokensPerSecond, 50);
  assert.equal(mixed.responses[1].tokensPerSecond, 20);
});

test("streamed usage can be displayed before tools settle while unfinished provider output has no rate", () => {
  const streaming = messageMetrics(modern("streaming", {time: {created: 1000, firstToken: 2000}}));
  assert.equal(streaming.tokensPerSecond, null);
  assert.equal(streaming.pending, true);
  const settling = messageMetrics(modern("settling", {time: {created: 1000, firstToken: 2000, streamed: 4000}}));
  assert.equal(settling.tokensPerSecond, 50);
  assert.equal(settling.pending, false);
  assert.equal(settling.completed, false);
});
