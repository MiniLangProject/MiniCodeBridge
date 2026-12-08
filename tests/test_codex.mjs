import assert from "node:assert/strict";
import test from "node:test";
import { CODEX_ALL_PROJECTS, CODEX_UNASSIGNED, CODEX_SOURCE_KINDS, codexActivity, codexEnvironmentLabel, codexMessage, codexOperation, codexSession, deviceServices, executeCodex } from "../server/minicodebridge/static/codex.mjs";
import { collectionPage, isMainSession, messageInfo, modelCatalog, operation } from "../server/minicodebridge/static/opencode.mjs";
import { collectConversationExport } from "../server/minicodebridge/static/export.mjs";

const thread = (extra = {}) => ({ id: "01962000-aaaa-7000-8000-000000000001", projectId: "project-original", name: "Original thread", preview: "Original preview", cwd: "/remote/original", source: "appServer", modelProvider: "openai", model: "model-original", createdAt: 1700000000, updatedAt: 1700000010, status: { type: "idle" }, environments: [{ environmentId: "remote-original", cwd: "/remote/original", runtimeWorkspaceRoots: ["/remote/original"] }], ...extra });
const entry = (id, type = "agentMessage", extra = {}) => ({ item: { id, type, text: "Original answer", ...extra }, turnId: "turn-original", startedAtMs: 1700000000000, completedAtMs: 1700000000010 });

test("Codex service is explicit while legacy device announcements keep OpenCode only", () => {
  assert.deepEqual(deviceServices({}), ["opencode"]);
  assert.deepEqual(deviceServices({ services: ["codex", "opencode", "codex", "unsupported"] }), ["codex", "opencode"]);
  assert.deepEqual(deviceServices({ services: ["unsupported"] }), []);
  assert.deepEqual(operation(3, "sessions", { projectID: "original" }), codexOperation("sessions", { projectID: "original" }));
});

test("projects page completely and retain original remote metadata and IDs", async () => {
  const project = { id: "project-original", name: "Remote project", roots: [{ path: "/remote/original" }], metadata: { remote: "opaque source metadata", anything: "retained" } };
  const calls = [];
  const result = await executeCodex(codexOperation("projects"), async (method, params) => {
    calls.push({ method, params });
    return params.cursor ? { data: [], nextCursor: null } : { data: [project], nextCursor: "opaque +/=" };
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].params.cursor, "opaque +/=");
  assert.equal(result.data[0].id, CODEX_ALL_PROJECTS);
  assert.deepEqual(result.data[1]._codex, project);
  assert.equal(result.data.at(-1).id, CODEX_UNASSIGNED);
  await assert.rejects(executeCodex(codexOperation("projects"), async () => ({ data: [], nextCursor: "repeated" })), /repeated pagination cursor/);
});

test("thread listing covers original sources/providers, account, archives and exact project scopes", async () => {
  for (const [projectID, expected] of [[CODEX_ALL_PROJECTS, undefined], [CODEX_UNASSIGNED, null], ["project-original", "project-original"]]) {
    await executeCodex(codexOperation("sessions", { projectID, archived: true, cursor: "opaque-next" }), async (method, params) => {
      assert.equal(method, "thread/list");
      assert.equal(params.projectId, expected);
      if (expected === undefined) assert.equal(Object.hasOwn(params, "projectId"), false);
      assert.deepEqual(params.modelProviders, []);
      assert.deepEqual(params.sourceKinds, CODEX_SOURCE_KINDS);
      assert.equal(params.currentAccountOnly, true);
      assert.equal(params.archived, true);
      assert.equal(params.cursor, "opaque-next");
      return { data: [thread()], nextCursor: "older" };
    });
  }
});

test("original UUIDs, descendants, remote environment and canAcceptDirectInput are retained", () => {
  const original = thread({ parentThreadId: "parent-uuid", canAcceptDirectInput: false });
  const value = codexSession({ thread: original });
  assert.equal(value.id, original.id);
  assert.equal(isMainSession(value), false);
  assert.equal(value.parentID, "parent-uuid");
  assert.equal(value._codexDirectInput, false);
  assert.equal(codexEnvironmentLabel(value), "remote-original");
  assert.deepEqual(codexSession(value)._codex, original);
  assert.deepEqual(codexActivity(codexSession(thread({ status: { type: "active", activeFlags: ["waitingOnApproval"] } }))), { type: "waiting" });
  assert.equal(isMainSession(codexSession(thread({ source: { subAgent: { thread_spawn: { parent_thread_id: "parent-original", depth: 1 } } } }))), false);
  const unlinked = codexSession(thread({ source: { subAgent: "review" }, parentThreadId: null }));
  assert.equal(isMainSession(unlinked), false, "an identified subagent never becomes a main chat when its parent is omitted");
  assert.equal(unlinked.parentID, null, "missing parent IDs must not be invented");
  assert.throws(() => codexSession(original, "different"), /different conversation/);
});

test("resume and prompt cannot override persisted remote cwd or environment", async () => {
  const calls = [], original = thread();
  const call = async (method, params) => { calls.push({ method, params }); return method === "thread/resume" ? { thread: original, model: "model-original" } : { turn: { id: "original-turn" } }; };
  await executeCodex(codexOperation("resume", { sessionID: original.id, directory: "/wrong", environments: [] }), call);
  await executeCodex(codexOperation("prompt", { sessionID: original.id, directory: "/wrong", text: "Continue original", model: { id: "model-real-slug", providerID: "openai", variant: "high" } }), call);
  assert.deepEqual(calls, [
    { method: "thread/resume", params: { threadId: original.id, excludeTurns: true } },
    { method: "turn/start", params: { threadId: original.id, input: [{ type: "text", text: "Continue original" }], model: "model-real-slug", effort: "high" } },
  ]);
});

test("new local chat needs an explicit absolute cwd and never creates from projectId alone", async () => {
  let writes = 0;
  const call = async (method, params) => { writes++; assert.equal(method, "thread/start"); assert.deepEqual(params, { cwd: "/home/user/selected", projectId: "project-original" }); return { thread: thread({ cwd: params.cwd, environments: [{ environmentId: "local", cwd: params.cwd }] }) }; };
  await assert.rejects(executeCodex(codexOperation("create", { projectID: "project-original" }), call), /absolute directory/);
  await assert.rejects(executeCodex(codexOperation("create", { projectID: "project-original", directory: "relative" }), call), /absolute directory/);
  assert.equal(writes, 0);
  await executeCodex(codexOperation("create", { projectID: "project-original", directory: "/home/user/selected" }), call);
  assert.equal(writes, 1);
});

test("model catalog uses runnable model slug and all pages, never the listing display ID", async () => {
  let calls = 0;
  const result = await executeCodex(codexOperation("models", { providerID: "openai" }), async (method, params) => {
    assert.equal(method, "model/list"); assert.equal(params.modelProvider, "openai"); calls++;
    return params.cursor ? { data: [{ id: "hidden", model: "hidden", hidden: true }], nextCursor: null } : { data: [{ id: "catalog-id", model: "runnable-slug", displayName: "Readable model", supportedReasoningEfforts: [{ reasoningEffort: "high" }], inputModalities: ["text"] }], nextCursor: "models-next" };
  });
  assert.equal(calls, 2);
  const models = modelCatalog(3, result);
  assert.equal(models[0].id, "runnable-slug");
  assert.deepEqual(models[0].variants, ["high"]);
});

test("flat history maps original content, tools and unknown records without changing raw data", async () => {
  const raw = [entry("message-original"), entry("tool-original", "commandExecution", { command: "git status", cwd: "/remote/original", aggregatedOutput: "clean", status: "completed", exitCode: 0 }), entry("event-original", "futureEvent", { arbitrary: { keep: true } })];
  const snapshot = structuredClone(raw);
  const result = await executeCodex(codexOperation("messages", { sessionID: thread().id, cursor: "items-next" }), async (method, params) => {
    assert.deepEqual({ method, params }, { method: "thread/items/list", params: { threadId: thread().id, limit: 50, sortDirection: "desc", cursor: "items-next" } });
    return { data: raw, nextCursor: "older" };
  });
  const page = collectionPage(result);
  assert.equal(page.next, "older");
  assert.equal(messageInfo(page.items[0]).service, "codex");
  assert.equal(page.items[1].parts[0].state.input.command, "git status");
  assert.deepEqual(page.items[2].codex.entry, raw[2]);
  assert.deepEqual(raw, snapshot);
  assert.equal(codexMessage(entry("user", "userMessage", { content: [{ type: "text", text: "Original prompt" }] })).info.role, "user");
});

test("stop interrupts only the original active turn and mutation failures are never retried", async () => {
  const calls = [];
  await assert.rejects(executeCodex(codexOperation("abort", { sessionID: thread().id }), async (method, params) => {
    calls.push({ method, params });
    if (method === "thread/turns/list") return { data: [{ id: "active-original", status: "inProgress" }, { id: "older", status: "completed" }] };
    throw new Error("Uncertain delivery");
  }), /Uncertain delivery/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { method: "turn/interrupt", params: { threadId: thread().id, turnId: "active-original" } });
});

test("Codex export includes every original item page and original remote thread metadata", async () => {
  const original = thread(), newer = entry("newer"), older = entry("older", "userMessage", { content: [{ type: "text", text: "Original question" }] });
  const methods = [];
  const read = command => executeCodex(command, async (method, params) => {
    methods.push(method);
    if (method === "thread/read") return { thread: original };
    if (method === "thread/items/list") return params.cursor ? { data: [older] } : { data: [newer], nextCursor: "older-items" };
    throw new Error("Unexpected export request");
  });
  const result = await collectConversationExport({ version: 3, sessionID: original.id, directory: "/do-not-override", read });
  assert.deepEqual(result.session, original);
  assert.deepEqual(result.messages, [older, newer]);
  assert.equal(result.snapshot.all_message_pages_collected, true);
  assert.equal(result.source.service, "codex");
  assert.deepEqual(methods, ["thread/read", "thread/items/list", "thread/items/list", "thread/read"]);
});
