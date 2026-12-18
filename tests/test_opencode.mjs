import test from "node:test";
import assert from "node:assert/strict";
import { collectionPage, isMainSession, messageInfo, modelCatalog, modelKey, modelReference, operation, projectDirectory, projectName, sessionInfo, sessionModel } from "../server/minicodebridge/static/opencode.mjs";
import { DeviceRequestQueue } from "../server/minicodebridge/static/request-queue.mjs";

test("v1 retains the original directory and message parts", () => {
  const directory = "C:\\Projects\\with spaces & symbols";
  const list = operation(1, "sessions", { directory });
  assert.equal(new URL("http://local" + list.path).searchParams.get("directory"), directory);
  const send = operation(1, "prompt", { sessionID: "ses_123", directory, text: "hello\nworld" });
  assert.match(send.path, /^\/session\/ses_123\/prompt_async\?/);
  assert.deepEqual(JSON.parse(send.body), { parts: [{ type: "text", text: "hello\nworld" }] });
  const record = messageInfo({ info: { id: "msg_1", role: "assistant", time: { created: 1780000000000 } }, parts: [{ type: "tool", tool: "read", state: { status: "completed", output: "<script>alert(1)</script>" } }] });
  assert.equal(record.id, "msg_1");
  assert.equal(record.parts[0].state.output, "<script>alert(1)</script>");
});

test("v2 uses text prompts and the actual project location", () => {
  const create = operation(2, "create", { directory: "/home/nils/project", title: "Work" });
  assert.equal(create.path, "/api/session");
  assert.deepEqual(JSON.parse(create.body), { title: "Work", location: { directory: "/home/nils/project" } });
  const send = operation(2, "prompt", { sessionID: "ses_1", text: "Continue", messageID: "msg_bridge_123" });
  assert.deepEqual(JSON.parse(send.body), { text: "Continue", id: "msg_bridge_123" });
  assert.equal(operation(2, "abort", { sessionID: "ses_1" }).path, "/api/session/ses_1/interrupt?resume=false");
});

test("v2 cursor pages preserve opaque cursor and avoid mixing initial filters", () => {  const page = collectionPage({ data: [{ id: "ses_a" }], cursor: { next: "a+/= &b", previous: null } });
  assert.equal(page.next, "a+/= &b");
  const path = operation(2, "sessions", { projectID: "project_a", cursor: page.next }).path;
  const params = new URL("http://local" + path).searchParams;
  assert.equal(params.get("cursor"), page.next);
  assert.equal(params.has("project"), false);
  assert.equal(params.has("order"), false);
  assert.throws(() => collectionPage({ error: "Unauthorized" }), /format/);
});

test("both current message shapes retain IDs, text and structured tool records", () => {
  const user = messageInfo({ id: "msg_user", type: "user", text: "Original text", time: { created: 1780000000000 } });
  assert.equal(user.role, "user");
  assert.deepEqual(user.parts, [{ type: "text", text: "Original text" }]);
  const assistant = messageInfo({ id: "msg_assistant", type: "assistant", content: [{ type: "text", text: "Reply" }, { type: "tool", name: "bash", state: { status: "running" } }] });
  assert.equal(assistant.parts.length, 2);
  assert.equal(assistant.parts[1].name, "bash");
  assert.equal(sessionInfo({ data: { id: "ses_1", location: { directory: "/actual" } } }).directory, "/actual");
});

test("session detail reads accept only the requested ID in raw V1 and wrapped V2 responses", () => {
  const raw = { id: "ses_original", title: "Renamed title", directory: "C:\\Work\\original" };
  const wrapped = { data: { id: "ses_original", title: "Renamed title", location: { directory: "/work/original" } } };
  for (const response of [raw, wrapped]) {
    const snapshot = structuredClone(response);
    const current = sessionInfo(response, "ses_original");
    assert.equal(current.id, "ses_original");
    assert.equal(current.title, "Renamed title");
    assert.equal(current.directory, response.directory || response.data.location.directory);
    assert.deepEqual(response, snapshot, "normalization must leave upstream records intact");
  }
});

test("a mismatched detail ID fails without accepting another conversation or rewriting its source", () => {
  for (const response of [
    { id: "ses_other", title: "Old title", parentID: "ses_parent" },
    { data: { id: "ses_other", title: "Old title", location: { directory: "/other" } } },
  ]) {
    const snapshot = structuredClone(response);
    assert.throws(() => sessionInfo(response, "ses_original"), {
      name: "Error", message: "OpenCode returned a different conversation than requested.",
    });
    assert.deepEqual(response, snapshot);
    // Collection/create responses still retain the ID actually returned.
    assert.equal(sessionInfo(response).id, "ses_other");
  }
  assert.throws(() => sessionInfo({ data: { title: "Missing ID" } }, "ses_original"), /did not return a session ID/);
});

test("session normalization preserves same-title identities and original fork or parent metadata", () => {
  const original = { id: "ses_original", title: "Shared title", parentID: null, location: { directory: "/work/original" } };
  const fork = { id: "ses_fork", title: "Shared title", fork: { sessionID: "ses_original", boundary: { type: "through", messageID: "msg_boundary" } }, location: { directory: "/work/original" } };
  const child = { id: "ses_child", title: "Shared title", parentID: "ses_original", directory: "/work/original" };
  const source = { data: [original, fork, child] };
  const snapshot = structuredClone(source);
  const sessions = collectionPage(source).items.map(value => sessionInfo(value));
  assert.deepEqual(sessions.map(session => session.id), ["ses_original", "ses_fork", "ses_child"]);
  assert.equal(new Set(sessions.map(session => session.title)).size, 1);
  assert.equal(Object.hasOwn(sessions[1], "parentID"), false);
  assert.deepEqual(sessions[1].fork, fork.fork);
  assert.equal(sessions[2].parentID, "ses_original");
  assert.deepEqual(sessionInfo({ data: fork }, "ses_fork").fork, fork.fork);
  assert.deepEqual(source, snapshot);
});

test("main-conversation membership hides explicit ancestry without hiding independent forks or guessing from titles", () => {
  const sessions = [
    { id: "ses_root", title: "Subagent task", parentID: null },
    { id: "ses_fork", title: "Shared title", fork: { sessionID: "ses_root" } },
    { id: "ses_empty", title: "Shared title", parentID: "" },
    { id: "ses_child", title: "Shared title", parentID: "ses_root" },
    { id: "ses_grandchild", title: "Shared title", parentID: "ses_child" },
    { id: "ses_alternate", title: "Shared title", parentId: "ses_root" },
  ];
  const snapshot = structuredClone(sessions);
  assert.deepEqual(sessions.map(value => sessionInfo(value)).filter(isMainSession).map(session => session.id), ["ses_root", "ses_fork", "ses_empty"]);
  assert.deepEqual(sessions, snapshot);
  assert.equal(isMainSession(null), false);
});

test("Windows and Linux project paths are named without changing their identity", () => {
  assert.equal(projectName({ canonical: "C:\\work\\MiniCodeBridge\\" }), "MiniCodeBridge");
  assert.equal(projectName({ worktree: "/home/nils/MiniSQL" }), "MiniSQL");
  assert.equal(projectDirectory({ canonical: "/new", worktree: "/old" }), "/new");
  assert.throws(() => operation(2, "prompt", { sessionID: "ses_1", text: "  " }), /message/);
  assert.equal(operation(2, "messages", { sessionID: "ses_a/b" }).path.includes("ses_a%2Fb"), true);
});

test("v2 model catalogs retain selectable aliases and expose display fields only", () => {
  const list = modelCatalog(2, { data: [
    { id: "coding-default", modelID: "actual-backend-model", providerID: "local", name: "My local model", enabled: true, headers: { Authorization: "secret" }, variants: [{ id: "high", settings: { apiKey: "secret" } }] },
    { id: "disabled", providerID: "local", enabled: false },
    { id: "image", providerID: "local", type: "image" },
    { id: "coding-default", providerID: "local" },
  ] });
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], { id: "coding-default", providerID: "local", name: "My local model", enabled: true, key: modelKey({ id: "coding-default", providerID: "local" }), variants: ["high"] });
  assert.equal(JSON.stringify(list).includes("secret"), false);
  assert.notEqual(modelKey({ providerID: "a/b", id: "c" }), modelKey({ providerID: "a", id: "b/c" }));
  assert.throws(() => modelCatalog(2, { error: "Unavailable" }), /catalog/);
});

test("model catalog reads use the actual project scope for each OpenCode version", () => {
  const directory = "C:\\Projects\\with spaces & symbols";
  const v2 = new URL("http://local" + operation(2, "models", { directory }).path);
  assert.equal(v2.pathname, "/api/model");
  assert.equal(v2.searchParams.get("location[directory]"), directory);
  assert.equal(v2.searchParams.has("directory"), false);
  const v1 = new URL("http://local" + operation(1, "models", { directory }).path);
  assert.equal(v1.pathname, "/provider");
  assert.equal(v1.searchParams.get("directory"), directory);
});

test("v1 model catalogs include only connected providers and accept the native projection", () => {
  const list = modelCatalog(1, { all: [
    { id: "connected", key: "secret", models: { "coding-model": { name: "Coding", variants: { fast: { temperature: 0.1 } } } } },
    { id: "offline", models: { unavailable: {} } },
  ], connected: ["connected"], default: { connected: "coding-model" } });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "coding-model");
  assert.deepEqual(list[0].variants, ["fast"]);
  assert.deepEqual(modelCatalog(1, { data: list }), list);
});

test("session state and historical messages retain model IDs and variants", () => {
  const latest = { id: "latest-model", providerID: "local", variant: "high" };
  const messages = [
    messageInfo({ id: "old", type: "assistant", model: { id: "old-model", providerID: "local" } }),
    messageInfo({ id: "switched", type: "model-switched", model: latest }),
  ];
  assert.deepEqual(sessionModel(2, { data: { id: "ses_1" } }, messages), latest);
  assert.deepEqual(sessionModel(2, { model: { id: "saved", providerID: "local" } }, messages), { id: "saved", providerID: "local" });
  assert.deepEqual(sessionModel(1, {}, [messageInfo({ info: { role: "assistant", providerID: "local", modelID: "v1-model" } })]), { id: "v1-model", providerID: "local" });
  assert.deepEqual(sessionModel(1, {}, [messageInfo({ info: { role: "user", model: { providerID: "local", modelID: "v1-model" }, variant: "fast" } })]), { id: "v1-model", providerID: "local", variant: "fast" });
  assert.deepEqual(modelReference(1, { providerID: "local", modelID: "model", variant: "fast" }), { id: "model", providerID: "local", variant: "fast" });
  assert.equal(sessionModel(2, {}, []), null);
});

test("v2 model selection uses catalog id while v1 sends modelID with the next prompt", () => {
  const model = { id: "vendor/alias", providerID: "local", variant: "high" };
  const selection = operation(2, "model", { sessionID: "ses_local", model });
  assert.equal(selection.path, "/api/session/ses_local/model");
  assert.deepEqual(JSON.parse(selection.body), { model });
  const prompt = operation(1, "prompt", { sessionID: "ses_local", text: "Continue", model, directory: "/work" });
  assert.deepEqual(JSON.parse(prompt.body), { parts: [{ type: "text", text: "Continue" }], model: { providerID: "local", modelID: "vendor/alias" }, variant: "high" });
  assert.throws(() => operation(1, "model", { sessionID: "ses_local", model }), /next message/);
});

test("rename and delete address the original session and restrict mutation payloads", () => {
  for (const version of [1, 2]) {
    const options = { sessionID: "ses_original", directory: "/work", title: "A clearer title 🌍" };
    const rename = operation(version, "rename", options);
    assert.equal(rename.method, "PATCH");
    assert.deepEqual(JSON.parse(rename.body), { title: options.title });
    assert.equal(new URL("http://local" + rename.path).pathname, (version === 2 ? "/api" : "") + "/session/ses_original");
    const remove = operation(version, "delete", options);
    assert.equal(remove.method, "DELETE");
    assert.equal(remove.body, null);
    assert.equal(remove.path, rename.path);
    assert.equal(operation(version, "session", options).path, rename.path);
    assert.throws(() => operation(version, "rename", { ...options, title: "  " }), /title/);
    assert.throws(() => operation(version, "rename", { ...options, title: "bad\ntitle" }), /title/);
  }
});

test("a renamed session keeps the original V1/V2 prompt address and exact message text", () => {
  const text = "Continue this original conversation.\nKeep **this** text unchanged. ✓";
  for (const version of [1, 2]) {
    const directory = version === 1 ? "C:\\Work\\original" : "/work/original";
    const original = { id: "ses_original", title: "Old name", directory };
    const rename = operation(version, "rename", { sessionID: original.id, directory, title: "New name" });
    const changed = { ...original, title: JSON.parse(rename.body).title };
    const confirmed = sessionInfo(version === 2 ? { data: changed } : changed, original.id);
    const prompt = operation(version, "prompt", { sessionID: confirmed.id, directory: confirmed.directory, text, messageID: "msg_original_request" });
    const url = new URL("https://local.test" + prompt.path);
    assert.equal(url.pathname, version === 1 ? "/session/ses_original/prompt_async" : "/api/session/ses_original/prompt");
    assert.equal(prompt.method, "POST");
    assert.equal(confirmed.id, original.id);
    assert.equal(confirmed.title, "New name");
    assert.deepEqual(JSON.parse(prompt.body), version === 1
      ? { parts: [{ type: "text", text }] }
      : { text, id: "msg_original_request" });
    if (version === 1) assert.equal(url.searchParams.get("directory"), directory);
  }
});

test("one computer's requests stay serialized even after a view is aborted", async () => {
  const queue = new DeviceRequestQueue();
  const controller = new AbortController();
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const dispatched = [];
  const first = queue.enqueue("computer-a", async () => {
    dispatched.push("read");
    await barrier;
    return "old view";
  }, controller.signal);
  const rejectedFirst = assert.rejects(first, { name: "AbortError" });
  await Promise.resolve();
  controller.abort();
  const stale = queue.enqueue("computer-a", () => { dispatched.push("stale"); }, controller.signal);
  const rejectedStale = assert.rejects(stale, { name: "AbortError" });
  const mutation = queue.enqueue("computer-a", () => { dispatched.push("send"); return "accepted"; });
  const otherComputer = queue.enqueue("computer-b", () => { dispatched.push("other computer"); });
  await otherComputer;
  assert.deepEqual(dispatched, ["read", "other computer"]);
  release();
  assert.equal(await mutation, "accepted");
  await rejectedFirst;
  await rejectedStale;
  assert.deepEqual(dispatched, ["read", "other computer", "send"]);
});

test("a failed request is never replayed and does not poison the next queue slot", async () => {
  const queue = new DeviceRequestQueue();
  let attempts = 0;
  const failed = queue.enqueue("a", () => { attempts += 1; throw new Error("delivery unknown"); });
  const assertion = assert.rejects(failed, /delivery unknown/);
  const next = queue.enqueue("a", () => "read state");
  assert.equal(await next, "read state");
  await assertion;
  assert.equal(attempts, 1);
});

test("one original message keeps its own attachment payloads behind a strict route", () => {
  const modern = operation(2, "message", { sessionID: "ses_1", messageID: "msg_abc123" });
  assert.deepEqual(modern, { method: "GET", path: "/api/session/ses_1/message/msg_abc123", body: null });
  const legacy = operation(1, "message", { sessionID: "ses_1", messageID: "msg_abc123", directory: "C:\\Projects\\Work" });
  assert.equal(new URL("http://local" + legacy.path).pathname, "/session/ses_1/message/msg_abc123");
  assert.equal(new URL("http://local" + legacy.path).searchParams.get("directory"), "C:\\Projects\\Work");
  for (const messageID of ["", "msg_", "message1", "msg_a/b", "../msg_a", "msg_" + "a".repeat(125)]) {
    assert.throws(() => operation(2, "message", { sessionID: "ses_1", messageID }), /original message/);
  }
  assert.throws(() => operation(2, "message", { sessionID: "ses_1" }), /original message/);
});
