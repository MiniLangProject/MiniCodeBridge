/** Explicit browser responses to original, connection-bound Codex requests. */
import { codexRPC } from "./codex.mjs";
const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = value => typeof value === "string" && new TextEncoder().encode(value).length <= 65536;
const check = (condition, message = "Codex returned an unsupported question format.") => { if (!condition) throw new Error(message); };
const field = (key, title, description = "") => ({ key, title, description, type: "string", required: true, hidden: false, when: [] });
const decisionLabel = value => ({ accept: "Approve once", decline: "Decline", cancel: "Cancel this turn" })[value] || value;
export function codexPending(payload, expectedThread) {
  check(record(payload) && Array.isArray(payload.data) && payload.data.length <= 128);
  return payload.data.map(value => codexQuestion(value, expectedThread));
}
export function codexQuestion(value, expectedThread) {
  check(record(value) && text(value.requestId) && value.requestId.length > 0 && record(value.params) && text(value.method));
  const p = value.params;
  const threadId = value.threadId || p.threadId;
  check(text(threadId) && threadId === expectedThread, "Codex returned a question for a different conversation.");
  const item = { version: 3, id: value.requestId, requestID: value.requestId, sessionID: threadId, title: "Codex has a question", fields: [],
    method: value.method, original: value, blocking: p.isBlocking !== false, cancellable: false, unsupported: false };
  if (value.method === "item/tool/requestUserInput" || value.method === "tool/requestUserInput") {
    check(Array.isArray(p.questions) && p.questions.length > 0 && p.questions.length <= 64);
    const keys = new Set();
    item.fields = p.questions.map(q => {
      check(record(q) && text(q.id) && q.id && !keys.has(q.id) && text(q.header) && text(q.question)); keys.add(q.id);
      check(q.options == null || Array.isArray(q.options));
      const offered = new Set();
      const options = q.options?.map(option => { check(record(option) && text(option.label) && !offered.has(option.label) && text(option.description || "")); offered.add(option.label); return { value: option.label, label: option.label, description: option.description || "" }; });
      check(!options || options.length <= 128);
      return { ...field(q.id, q.header, q.question), ...(options?.length ? { options } : {}), custom: q.isOther === true, secret: q.isSecret === true };
    });
  } else if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(value.method)) {
    item.title = value.method.includes("commandExecution") ? "Codex requests command approval" : "Codex requests file-change approval";
    const values = p.availableDecisions == null ? ["accept", "decline", "cancel"] : p.availableDecisions;
    check(Array.isArray(values));
    const options = [...new Set(values.filter(v => ["accept", "decline", "cancel"].includes(v)))].map(value => ({ value, label: decisionLabel(value), description: "", translate: true }));
    const details = [p.reason, p.command, p.cwd, p.environmentId, p.networkApprovalContext ? JSON.stringify(p.networkApprovalContext, null, 2) : ""].filter(text).join("\n\n");
    check(text(details));
    if (!options.length) item.unsupported = true;
    item.fields = [{ ...field("decision", item.title, details), options, custom: false, translate: true }];
    item.review = JSON.stringify(p, null, 2);
    if (value.method.includes("fileChange")) item.needsReview = true;
    item.cancellable = options.some(value => value.value === "cancel");
  } else if (value.method === "item/permissions/requestApproval") {
    item.title = "Codex requests additional permissions";
    item.fields = [{ ...field("decision", "Review these permissions in the local Codex application", JSON.stringify(p.permissions || {}, null, 2)),
      options: [{ value: "decline", label: "Decline additional permissions", description: "", translate: true }], custom: false, translate: true }];
  } else if (value.method === "mcpServer/elicitation/request") {
    item.title = text(p.message) ? p.message : "Codex has a question";
    item.cancellable = true;
    if (p.mode === "url") {
      check(text(p.url)); item.fields = [{ ...field("confirmed", "Complete the external step"), type: "external", url: p.url, translate: true }];
    } else if (["form", "openai/form", "openaiForm"].includes(p.mode) && record(p.requestedSchema) && record(p.requestedSchema.properties)) {
      const schema = p.requestedSchema;
      if (schema.type !== "object" || Object.keys(schema.properties).length > 64 || (schema.required !== undefined && (!Array.isArray(schema.required) || !schema.required.every(key => typeof key === "string" && Object.hasOwn(schema.properties, key))))) item.unsupported = true;
      else for (const [key, spec] of Object.entries(schema.properties)) {
        if (!record(spec) || !["string", "number", "integer", "boolean"].includes(spec.type)
            || spec.oneOf || spec.anyOf || spec.allOf || spec.not || spec.if || spec.$ref || spec.items || spec.pattern || spec.exclusiveMinimum || spec.exclusiveMaximum || spec.multipleOf
            || (spec.title !== undefined && !text(spec.title)) || (spec.description !== undefined && !text(spec.description))) { item.unsupported = true; break; }
        const f = { ...field(key, spec.title || key, spec.description || ""), type: spec.type, required: (schema.required || []).includes(key) };
        if (spec.enum) {
          if (spec.type !== "string" || !Array.isArray(spec.enum) || !spec.enum.length || spec.enum.length > 128 || !spec.enum.every(text) || new Set(spec.enum).size !== spec.enum.length
              || (spec.enumNames !== undefined && (!Array.isArray(spec.enumNames) || spec.enumNames.length !== spec.enum.length || !spec.enumNames.every(text)))) { item.unsupported = true; break; }
          f.options = spec.enum.map((v, i) => ({ value: v, label: spec.enumNames?.[i] || v, description: "" })); f.custom = false;
        }
        for (const bound of ["minimum", "maximum", "minLength", "maxLength"]) if (Object.hasOwn(spec, bound)) {
          if (!Number.isFinite(spec[bound]) || (bound.endsWith("Length") && (!Number.isSafeInteger(spec[bound]) || spec[bound] < 0))) { item.unsupported = true; break; }
          f[bound] = spec[bound];
        }
        if (spec.format) { item.unsupported = true; break; }
        // Defaults are hints, never a preselected answer or approval.
        item.fields.push(f);
      }
    } else item.unsupported = true;
  } else item.unsupported = true;
  if (item.unsupported) { item.fields = []; item.cancellable = false; }
  return item;
}
/** Approval must include the exact pending patch, never an inferred filesystem diff. */
export function codexApprovalReview(item, payload) {
  if (!item.needsReview) return item;
  const p = item.original.params;
  const entry = payload?.data?.find(value => value?.item?.id === p.itemId && value.turnId === p.turnId);
  const complete = entry?.item?.type === "fileChange" && Array.isArray(entry.item.changes) && !entry.outputDeferred;
  const review = complete ? JSON.stringify({ request: p, item: entry.item }, null, 2) : "";
  const available = complete && new TextEncoder().encode(review).length <= 1024 * 1024;
  return { ...item, review: available ? review : "", reviewUnavailable: !available, reviewVerified: available,
    fields: item.fields.map(f => ({ ...f, options: available ? f.options : f.options.filter(option => option.value !== "accept") })) };
}
export function codexQuestionResponse(item, body, cancel = false) {
  check(!item.unsupported, "Complete this request in the local Codex application.");
  const answer = body?.answer || {};
  if (item.method === "item/tool/requestUserInput" || item.method === "tool/requestUserInput") {
    check(!cancel, "This Codex question has no separate cancellation action. Stop the conversation if needed.");
    const answers = Object.create(null);
    for (const f of item.fields) answers[f.key] = { answers: Array.isArray(answer[f.key]) ? answer[f.key] : [answer[f.key]] };
    return { answers };
  }
  if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(item.method)) {
    const decision = cancel ? "cancel" : answer.decision;
    check(decision !== "accept" || !item.needsReview || item.reviewVerified === true, "Review the file changes in the local Codex application before approving.");
    check(item.fields[0].options.some(option => option.value === decision));
    return { decision };
  }
  if (item.method === "item/permissions/requestApproval") { check(answer.decision === "decline"); return { permissions: {}, scope: "turn" }; }
  if (item.method === "mcpServer/elicitation/request") return { action: cancel ? "cancel" : "accept", content: cancel || item.original.params.mode === "url" ? null : answer };
  throw new Error("Complete this request in the local Codex application.");
}
export function codexQuestionOperation(item, body, cancel = false) {
  return codexRPC("bridge/requests/respond", { threadId: item.sessionID, requestId: item.requestID, response: codexQuestionResponse(item, body, cancel) });
}
