import test from "node:test";
import assert from "node:assert/strict";
import {
  buildActivityIndex, describeBackground, describeTool, sourceInfo, summarizeLog,
} from "../server/minicodebridge/static/activity-data.mjs";
import { messageInfo } from "../server/minicodebridge/static/opencode.mjs";

function launch({ id = "message-launch", job = "job-example", command = "run-tests", metadata = {}, input = {}, source = {} } = {}) {
  return messageInfo({
    id, type: "assistant", ...source,
    content: [{
      id: "part-" + id, type: "tool", name: "shell",
      state: {
        status: "completed", input: { command, ...input },
        content: [{ type: "text", text: "Started in background." }],
        metadata: { shellID: job, status: "running", truncated: false, ...metadata },
      },
    }],
  });
}

function background({
  id = "message-result", job = "job-example", command = "run-tests", output = "Finished.",
  state = "completed", newline = "\n", trailing = "", metadata = {}, source = {},
} = {}) {
  return messageInfo({
    id, type: "synthetic", description: "Background result",
    text: `<background-result kind="shell" id="${job}" state="${state}" command="${command}">${newline}${output}${newline}</background-result>${trailing}`,
    metadata: { source: "shell", state, jobID: job, shellID: job, exit: 0, truncated: false, ...metadata },
    ...source,
  });
}

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

test("native provenance and exact preceding shell IDs identify a background result without altering source", () => {
  const records = freeze([launch(), background()]);
  const before = JSON.stringify(records);
  const index = buildActivityIndex(records);
  const result = describeBackground(records[1], index);
  assert.equal(result.kind, "background");
  assert.equal(result.recordID, "message-result");
  assert.equal(result.pairing, "matched");
  assert.equal(result.extracted, true);
  assert.equal(result.command, "run-tests");
  assert.equal(result.output, "Finished.");
  assert.deepEqual(result.origin, { recordID: "message-launch", partID: "part-message-launch", partIndex: 0 });
  assert.strictEqual(result.raw, records[1].source);
  assert.strictEqual(result.metadata, records[1].source.metadata);
  assert.equal(result.rawText, records[1].source.text);
  assert.equal(JSON.stringify(records), before);
});

test("user or assistant text quoting envelopes never gains synthetic provenance", () => {
  for (const type of ["user", "assistant", "system", "compaction", "idle"]) {
    const record = background({ source: { type } });
    assert.equal(describeBackground(record, buildActivityIndex([launch(), record])), null);
  }
  const fake = background();
  fake.source.type = "user";
  fake.role = "synthetic";
  assert.equal(describeBackground(fake), null, "normalized role alone cannot override original user provenance");
  assert.equal(describeBackground(background({ metadata: { source: "other" } })), null);
});

test("sourceInfo preserves unknown native system, compaction, idle and V1 fields by reference", () => {
  for (const type of ["system", "compaction", "idle", "synthetic"]) {
    const original = { id: "native-" + type, type, text: "Original context", futureField: { retained: true } };
    const record = messageInfo(original);
    assert.strictEqual(sourceInfo(record), original);
    assert.deepEqual(sourceInfo(record).futureField, { retained: true });
  }
  const source = { info: { id: "v1-message", role: "assistant", unknown: [1, 2] }, parts: [] };
  assert.strictEqual(sourceInfo(messageInfo(source)), source.info);
  for (const value of [null, 1, [], {}, { source: [] }]) assert.deepEqual(sourceInfo(value), {});
});

test("legacy info/parts wrapping stays intact in the original-record fallback", () => {
  const modernOrigin = launch();
  const modernResult = background();
  const originSource = {
    info: { id: modernOrigin.id, role: "assistant" }, parts: modernOrigin.parts,
    future: { retained: "outside info" },
  };
  const resultSource = {
    info: { ...modernResult.source, role: "synthetic" }, parts: [],
    future: { retained: "outside info" },
  };
  const records = freeze([messageInfo(originSource), messageInfo(resultSource)]);
  const descriptor = describeBackground(records[1], buildActivityIndex(records));
  assert.equal(descriptor.extracted, true);
  assert.strictEqual(descriptor.raw, resultSource);
  assert.strictEqual(sourceInfo(records[1]), resultSource.info);
  assert.deepEqual(descriptor.raw.future, { retained: "outside info" });
});

test("literal multiline commands, quotes, redirections and tag-shaped strings need no XML parsing", () => {
  const command = 'Write-Output "literal > value"\n$code = "<background-result>"\nWrite-Output $code > "C:\\demo\\result.txt"';
  const output = 'A <script>literal</script> line\n</background-result>\nLast line\n';
  const records = freeze([launch({ command }), background({ command, output })]);
  const result = describeBackground(records[1], buildActivityIndex(records));
  assert.equal(result.extracted, true);
  assert.equal(result.command, command);
  assert.equal(result.output, output);
  assert.equal(result.rawText, records[1].source.text);
});

test("CRLF wrappers, optional final newline and empty output retain exact interior whitespace", () => {
  const command = "echo first\r\necho second";
  const output = "first\r\nsecond\r\n";
  const records = [launch({ command }), background({ command, output, newline: "\r\n", trailing: "\r\n" })];
  assert.equal(describeBackground(records[1], buildActivityIndex(records)).output, output);
  for (const compact of [false, true]) {
    const record = background({ output: "" });
    if (compact) record.source.text = record.source.text.replace('>\n\n</background-result>', '>\n</background-result>');
    const result = describeBackground(record, buildActivityIndex([launch(), record]));
    assert.equal(result.extracted, true);
    assert.equal(result.output, "");
    assert.equal(result.summary, null);
  }
});

test("missing, future and ambiguous origins keep a lossless raw fallback", () => {
  const result = background();
  for (const records of [[result], [result, launch()]]) {
    const descriptor = describeBackground(result, buildActivityIndex(records));
    assert.equal(descriptor.pairing, "missing");
    assert.equal(descriptor.output, null);
    assert.equal(descriptor.rawText, result.source.text);
  }
  for (const second of [launch({ id: "second-launch" }), launch({ id: "second-launch", command: null })]) {
    const descriptor = describeBackground(result, buildActivityIndex([launch(), second, result]));
    assert.equal(descriptor.pairing, "ambiguous");
    assert.equal(descriptor.extracted, false);
    assert.equal(descriptor.origin, null);
    assert.equal(descriptor.rawText, result.source.text);
  }
});

test("mismatched commands, wrapper IDs, incomplete wrappers and unknown formats never use guessed boundaries", () => {
  const changes = [
    text => text.replace('command="run-tests"', 'command="different-command"'),
    text => text.replace('id="job-example"', 'id="another-job"'),
    text => text.replace('state="completed"', 'state="running"'),
    text => text.replace('kind="shell"', 'kind="other"'),
    text => text.replace('</background-result>', ''),
    text => text + '\nUnrelated trailing content',
    text => 'Before the wrapper\n' + text,
    text => text.replace('command="run-tests"', "command='run-tests'"),
  ];
  for (const change of changes) {
    const result = background();
    result.source.text = change(result.source.text);
    const descriptor = describeBackground(result, buildActivityIndex([launch(), result]));
    assert.equal(descriptor.pairing, "invalid");
    assert.equal(descriptor.output, null);
    assert.equal(descriptor.command, null);
    assert.equal(descriptor.rawText, result.source.text);
  }
});

test("crossed normalized/source identities, job IDs and explicit session IDs do not correlate", () => {
  const alteredOrigin = launch();
  alteredOrigin.id = "another-original-message";
  const result = background();
  assert.equal(describeBackground(result, buildActivityIndex([alteredOrigin, result])).extracted, false);
  const alteredResult = background();
  alteredResult.id = "another-result-message";
  assert.equal(describeBackground(alteredResult, buildActivityIndex([launch(), alteredResult])).pairing, "invalid");
  const crossedJob = background({ metadata: { shellID: "other-job" } });
  assert.equal(describeBackground(crossedJob, buildActivityIndex([launch(), crossedJob])).pairing, "invalid");
  const crossedSession = background({ source: { sessionID: "session-b" } });
  assert.equal(describeBackground(crossedSession, buildActivityIndex([launch({ source: { sessionID: "session-a" } }), crossedSession])).pairing, "invalid");
  const wrongRole = launch({ source: { type: "user" } });
  assert.equal(describeBackground(result, buildActivityIndex([wrongRole, result])).pairing, "missing");
});

test("duplicate original message IDs are ambiguous even when shell IDs or source objects appear unique", () => {
  const origin = launch();
  const duplicate = launch({ job: "different-job" });
  const result = background();
  assert.equal(describeBackground(result, buildActivityIndex([origin, duplicate, result])).pairing, "ambiguous");
  const anotherResult = background();
  assert.equal(describeBackground(result, buildActivityIndex([origin, result, anotherResult])).pairing, "ambiguous");
});

test("completed launch is historical and its later loaded result remains separately associated", () => {
  const origin = launch();
  const part = origin.parts[0];
  const before = describeTool(part, buildActivityIndex([origin]), origin);
  assert.equal(before.invocationStatus, "completed");
  assert.equal(before.status, "completed");
  assert.equal(before.backgroundLaunch, true);
  assert.equal(before.backgroundResult, null);
  const result = background({ metadata: { exit: 1, truncated: true } });
  const after = describeTool(part, buildActivityIndex([origin, result]), origin);
  assert.equal(after.status, "completed");
  assert.equal(after.backgroundLaunch, true);
  assert.equal(after.exit, null, "result exit must not rewrite the original invocation metadata");
  assert.deepEqual(after.backgroundResult, { recordID: "message-result", state: "completed", exit: 1, truncated: true });
  assert.equal(part.state.metadata.status, "running");
});

test("tool descriptors preserve typed content, inputs, metadata, errors and Windows-sized exit values", () => {
  const raw = freeze({
    id: "native-tool", type: "tool", name: "shell",
    state: {
      status: "completed", input: { command: "build", unknown: "retained" },
      content: [{ type: "text", text: "First\n" }, { type: "text", text: "Second" }],
      metadata: { exit: 4294967295, truncated: true, files: [{ path: "example.txt" }], future: { kept: true } },
    },
  });
  const tool = describeTool(raw);
  assert.strictEqual(tool.raw, raw);
  assert.strictEqual(tool.output, raw.state.content);
  assert.strictEqual(tool.input, raw.state.input);
  assert.strictEqual(tool.metadata, raw.state.metadata);
  assert.equal(tool.textOutput, "First\n\n\nSecond");
  assert.equal(tool.exit, 4294967295);
  assert.equal(tool.truncated, true);
  assert.equal(tool.invocationStatus, "completed");
  assert.equal(tool.backgroundLaunch, false);
  const error = { message: "Tool failure", data: { retained: true } };
  assert.strictEqual(describeTool({ type: "tool", state: { status: "error", error } }).error, error);
  assert.strictEqual(describeTool({ type: "tool", state: { metadata: { error } } }).error, error);
});

test("legacy tool fields, unknown content, empty and missing outputs stay distinguishable", () => {
  const legacy = { type: "tool-result", name: "read", status: "completed", arguments: { path: "sample.md" }, result: "# Original source" };
  assert.equal(describeTool(legacy).output, "# Original source");
  assert.equal(describeTool(legacy).textOutput, "# Original source");
  assert.strictEqual(describeTool(legacy).input, legacy.arguments);
  const mixed = [{ type: "text", text: "Visible" }, { type: "future", retained: [1, 2] }];
  assert.strictEqual(describeTool({ state: { content: mixed } }).output, mixed);
  assert.equal(describeTool({ state: { content: mixed } }).textOutput, null);
  assert.equal(describeTool({ state: { content: [] } }).textOutput, "");
  assert.equal(describeTool({ state: { output: "" } }).textOutput, "");
  assert.equal(describeTool({ state: { status: "pending" } }).output, null);
  assert.equal(describeTool({ state: { status: "pending" } }).invocationStatus, "pending");
  assert.equal(describeTool({ state: { output: "Recorded, but no lifecycle status" } }).invocationStatus, "recorded");
});

test("malformed metadata cannot become numeric exits, false truncation or synthesized job status", () => {
  for (const value of ["1", true, NaN, Infinity, {}, [], Number.MAX_SAFE_INTEGER + 1]) {
    const tool = describeTool({ name: "shell", state: { status: "completed", metadata: { exit: value, truncated: "true", status: "running", shellID: [] } } });
    assert.equal(tool.exit, null);
    assert.equal(tool.truncated, false);
    assert.equal(tool.backgroundLaunch, false);
  }
  for (const value of [null, 1, [], { state: [] }, { tool: {}, state: { status: [] } }]) {
    assert.equal(typeof describeTool(value).name, "string");
  }
  const malformed = background({ metadata: { shellID: {}, jobID: "job-example" } });
  assert.equal(describeBackground(malformed, buildActivityIndex([launch(), malformed])).pairing, "invalid");
});

test("five compiler failure rows remain separate from process completion and exit zero", () => {
  const output = "Full diagnostic before summary.\n\n==== SUMMARY ====\n"
    + ["case-one", "case-two", "case-three", "case-four", "case-five"].map(name => name + " COMPILE_FAIL").join("\n")
    + "\n\nRemaining log text is retained.\n";
  const result = background({ output });
  const descriptor = describeBackground(result, buildActivityIndex([launch(), result]));
  assert.equal(descriptor.state, "completed");
  assert.equal(descriptor.exit, 0);
  assert.equal(descriptor.output, output);
  assert.equal(descriptor.summary.total, 5);
  assert.equal(descriptor.summary.failureCount, 5);
  assert.equal(descriptor.summary.counts.COMPILE_FAIL, 5);
  assert.ok(descriptor.summary.rows.every(row => row.failed && row.category === "failed"));
  assert.equal(descriptor.summary.scope, "reported-summary-rows");
});

test("strict SUMMARY rows expose reported pass/fail/skip categories and ignore ANSI colors only for parsing", () => {
  const output = "\u001b[1;36m==== SUMMARY ====\u001b[0m\r\n"
    + "alpha \u001b[32mPASS\u001b[0m\r\nbeta FAIL\r\ngamma RUN_FAIL\r\ndelta TIMEOUT\r\nepsilon SKIP\r\nzeta SKIPPED\r\n";
  const result = summarizeLog(output);
  assert.equal(result.total, 6);
  assert.equal(result.failureCount, 3);
  assert.deepEqual(result.rows.map(row => row.category), ["passed", "failed", "failed", "failed", "skipped", "skipped"]);
  assert.deepEqual(result.rows.map(row => row.failed), [false, true, true, true, false, false]);
  assert.equal(result.counts.PASS, 1);
  assert.ok(output.includes("\u001b["), "source remains unchanged");
});

test("quoted examples, code fences, commands and generic error prose produce no invented summary", () => {
  const table = "==== SUMMARY ====\nexample FAIL";
  const sources = [
    "There was an error, but this is not a result table.",
    "Summary: example FAIL", "==== SUMMARY ====\nAn example would be:\nexample FAIL",
    "echo '==== SUMMARY ===='\necho 'example FAIL'",
    "```text\n" + table + "\n```", "~~~~text\n" + table + "\n~~~~",
    "> ==== SUMMARY ====\n> example FAIL", "    ==== SUMMARY ====\n    example FAIL",
    "\t==== SUMMARY ====\n\texample FAIL", "'==== SUMMARY ===='\n'example FAIL'",
    "==== SUMMARY ====\nexample UNKNOWN", "==== SUMMARY ====\nexample FAIL was expected",
    "==== SUMMARY ====\nexample FAIL\nanother UNKNOWN",
    "==== SUMMARY ====\nexample \u001b[2KFAIL", // Cursor actions are not color metadata.
    table + "\n\n" + table, "==== SUMMARY ====\n", null, {}, [],
  ];
  for (const source of sources) assert.equal(summarizeLog(source), null, String(source));
  assert.equal(summarizeLog("```text\n" + table + "\n```\n\n==== SUMMARY ====\nreal PASS").total, 1);
});

test("oversized or ambiguous input fails closed without partial counts or dropping original content", () => {
  assert.equal(summarizeLog("x".repeat(256 * 1024 + 1)), null);
  assert.equal(summarizeLog("\n".repeat(17000) + "==== SUMMARY ====\ncase FAIL"), null);
  assert.equal(summarizeLog("==== SUMMARY ====\n" + Array.from({ length: 1001 }, (_, index) => "case-" + index + " FAIL").join("\n")), null);
  const result = background();
  const manyRecords = [...Array(20000).fill(launch()), result];
  const descriptor = describeBackground(result, buildActivityIndex(manyRecords));
  assert.equal(descriptor.pairing, "invalid");
  assert.equal(descriptor.extracted, false);
  assert.equal(descriptor.rawText, result.source.text);
  const oversized = background({ output: "x".repeat(4 * 1024 * 1024 + 1) });
  const fallback = describeBackground(oversized, buildActivityIndex([launch(), oversized]));
  assert.equal(fallback.pairing, "invalid");
  assert.equal(fallback.rawText, oversized.source.text);
});
