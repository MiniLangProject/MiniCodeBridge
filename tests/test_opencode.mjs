import test from "node:test";
import assert from "node:assert/strict";
import { collectionPage, messageInfo, operation, projectDirectory, projectName, sessionInfo } from "../server/minicodebridge/static/opencode.mjs";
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

test("v2 cursor pages preserve opaque cursor and avoid mixing initial filters", () => {
  const page = collectionPage({ data: [{ id: "ses_a" }], cursor: { next: "a+/= &b", previous: null } });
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

test("Windows and Linux project paths are named without changing their identity", () => {
  assert.equal(projectName({ canonical: "C:\\work\\MiniCodeBridge\\" }), "MiniCodeBridge");
  assert.equal(projectName({ worktree: "/home/nils/MiniSQL" }), "MiniSQL");
  assert.equal(projectDirectory({ canonical: "/new", worktree: "/old" }), "/new");
  assert.throws(() => operation(2, "prompt", { sessionID: "ses_1", text: "  " }), /message/);
  assert.equal(operation(2, "messages", { sessionID: "ses_a/b" }).path.includes("ses_a%2Fb"), true);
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
