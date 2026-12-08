import { codexPending, codexQuestionOperation, codexApprovalReview } from "./codex-questions.mjs";
import { codexRPC, codexOperation, codexSession } from "./codex.mjs";
import { activeQuestionFields, pendingQuestions, questionAnswers, questionDetail, questionList, questionInfo, questionOperation, supportsQuestions, QuestionContractError } from "./question-data.mjs";
import { operation, sessionInfo } from "./opencode.mjs";
import { bindText, message, t } from "./i18n.mjs";

const POLL_MS = 4000, MAX_DIRECTORIES = 4, MAX_ANCESTRY_READS = 12;
const own = (value, key) => Object.hasOwn(value, key);
const itemKey = item => item.sessionID + ":" + item.id;
const signature = item => JSON.stringify([item.id, item.sessionID, item.title, item.fields, item.original, item.review, item.reviewUnavailable]);
function node(document, tag, className = "", text = "") {
  const element = document.createElement(tag); element.className = className; element.textContent = text; return element;
}
function label(document, tag, key, className = "", params = {}) {
  const element = node(document, tag, className); bindText(element, key, params); return element;
}
const parentID = session => {
  const value = session?.parentID || session?.parentId || "";
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : "";
};

/** A bounded live view of original pending requests, never a second conversation store. */
export function createQuestionsView({ relay, confirm = async () => false, onChange = () => {}, onResolved = () => {}, document = globalThis.document }) {
  const root = document.getElementById("questions-panel"), list = document.getElementById("questions-list");
  const banner = document.getElementById("questions-status"), status = document.getElementById("questions-status-text");
  const jump = document.getElementById("questions-jump"), notice = document.getElementById("questions-notice");
  const refresh = document.getElementById("questions-refresh"), scroll = document.getElementById("conversation-scroll");
  let context = null, contextKey = "", generation = 0, items = [], fresh = false, active = false, destroyed = false;
  let readAbort = new AbortController(), pendingRead = null, currentNotice = null, noticeError = false, partial = false, timer = null;
  let action = null, lastRendered = "", nextID = 0;
  const drafts = new Map(), uncertain = new Set(), inflight = new Set(), codexSubscriptions = new Set(), listeners = [];
  const window = document.defaultView;
  const listen = (element, name, handler) => { element.addEventListener(name, handler); listeners.push(() => element.removeEventListener(name, handler)); };
  const eligible = () => active && !destroyed && !document.hidden && context?.online && supportsQuestions(context.connectorVersion);
  const identity = item => contextKey + ":" + itemKey(item);
  const current = token => eligible() && token.generation === generation && token.contextKey === contextKey;
  const stopTimer = () => { if (timer !== null) window.clearTimeout(timer); timer = null; };
  const schedule = () => {
    stopTimer();
    if (eligible() && !pendingRead && !action) timer = window.setTimeout(() => { timer = null; void load(); }, POLL_MS);
  };
  const serviceText = value => context?.version === 3 && typeof value === "string" ? value.replaceAll("OpenCode", "Codex") : value;
  const announce = (value = null, error = false) => { currentNotice = serviceText(value); noticeError = error; };
  const waiting = () => Boolean(context && items.some(item => item.blocking !== false) && active);

  function invalidate(clear = false) {
    generation++; readAbort.abort(); readAbort = new AbortController(); pendingRead = null; action = null; fresh = false; stopTimer();
    if (clear) { items = []; codexSubscriptions.clear(); lastRendered = ""; partial = false; announce(); }
  }

  function draftFor(item) {
    const key = identity(item), fingerprint = signature(item);
    let draft = drafts.get(key);
    if (!draft || draft.fingerprint !== fingerprint) {
      const answers = Object.create(null), custom = new Set();
      for (const field of item.fields) {
        if (own(field, "default")) {
          answers[field.key] = Array.isArray(field.default) ? [...field.default] : field.default;
          if (field.options && (Array.isArray(field.default) ? field.default.some(value => !field.options.some(option => option.value === value)) : !field.options.some(option => option.value === field.default))) custom.add(field.key);
        }
      }
      draft = { fingerprint, answers, custom, customText: Object.create(null), controls: new Map(), fieldNodes: new Map(), error: null };
      drafts.set(key, draft);
      while (drafts.size > 128) drafts.delete(drafts.keys().next().value);
    }
    return draft;
  }

  function updateConditions(item, draft) {
    const visible = new Set(activeQuestionFields(item, draft.answers).filter(field => !field.hidden).map(field => field.key));
    for (const [key, element] of draft.fieldNodes) element.hidden = !visible.has(key);
  }

  function addField(form, item, field, draft, disabled) {
    const section = node(document, "fieldset", "question-field");
    section.dataset.fieldKey = field.key;
    const legend = node(document, "legend", "question-field-title", field.translate ? t(field.title) : field.title);
    if (field.required) legend.append(label(document, "span", "Required", "question-required"));
    section.append(legend);
    if (field.description) section.append(node(document, "p", "question-description", field.description));
    if (field.format) section.append(label(document, "p", "Requested format: {format}", "question-help", { format: field.format }));
    const id = "question-field-" + ++nextID;
    const update = value => {
      if (value === undefined) delete draft.answers[field.key]; else draft.answers[field.key] = value;
      draft.error = null; updateConditions(item, draft);
    };
    const register = (element, suffix = "") => {
      element.dataset.questionControl = JSON.stringify([field.key, suffix]);
      element.disabled = disabled;
      draft.controls.set(JSON.stringify([field.key, suffix]), element);
      return element;
    };
    const choice = (value, text, description, multiple = false, selected = false, suffix = ":option:" + String(value)) => {
      const row = node(document, "label", "question-option"), input = register(document.createElement("input"), suffix);
      input.type = multiple ? "checkbox" : "radio"; input.name = id; input.value = String(value); input.checked = selected;
      const words = node(document, "span", "question-option-text"); words.append(node(document, "span", "question-option-label", text));
      if (description) words.append(node(document, "span", "question-option-description", description));
      row.append(input, words); section.append(row); return input;
    };
    if (field.type === "external") {
      let url;
      try { url = new URL(field.url); } catch { /* The untrusted URL stays text. */ }
      if (url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password) {
        const link = node(document, "a", "question-external", field.url); link.href = url.href; link.target = "_blank"; link.rel = "noopener noreferrer";
        section.append(link);
      } else section.append(node(document, "p", "question-description", field.url));
      const input = choice(true, t("I have completed this external step"), "", true, draft.answers[field.key] === true);
      input.addEventListener("change", () => update(input.checked ? true : undefined));
    } else if (field.type === "boolean") {
      for (const [value, key] of [[true, "Yes"], [false, "No"]]) {
        const input = choice(value, t(key), "", false, draft.answers[field.key] === value);
        input.addEventListener("change", () => { if (input.checked) update(value); });
      }
    } else if (field.options) {
      const multiple = field.type === "multiselect";
      const selected = () => Array.isArray(draft.answers[field.key]) ? draft.answers[field.key] : [];
      let customInput;
      const updateMultiple = () => {
        const values = field.options.filter(option => draft.controls.get(JSON.stringify([field.key, ":option:" + option.value]))?.checked).map(option => option.value);
        if (draft.custom.has(field.key) && customInput?.value) values.push(customInput.value);
        update(values);
      };
      for (const option of field.options) {
        const input = choice(option.value, option.translate ? t(option.label) : option.label, option.description, multiple, multiple ? selected().includes(option.value) : !draft.custom.has(field.key) && draft.answers[field.key] === option.value);
        input.addEventListener("change", () => {
          if (multiple) updateMultiple();
          else if (input.checked) {
            draft.custom.delete(field.key); if (customInput) customInput.hidden = true; update(option.value);
          }
        });
      }
      if (field.custom) {
        const customChoice = choice("__custom", t("Write your own answer"), "", multiple, draft.custom.has(field.key), ":custom-choice");
        customInput = register(document.createElement(field.secret ? "input" : "textarea"), ":custom");
        if (field.secret) { customInput.type = "password"; customInput.autocomplete = "off"; } else customInput.rows = 2;
        customInput.maxLength = 65536;
        customInput.setAttribute("aria-label", t("Your own answer")); customInput.placeholder = t("Your own answer");
        customInput.dataset.i18nAriaLabel = "Your own answer"; customInput.dataset.i18nPlaceholder = "Your own answer";
        customInput.className = "question-custom"; customInput.hidden = !draft.custom.has(field.key);
        customInput.value = draft.customText[field.key] ?? (draft.custom.has(field.key) ? (multiple ? selected().find(value => !field.options.some(option => option.value === value)) || "" : draft.answers[field.key] || "") : "");
        section.append(customInput);
        customChoice.addEventListener("change", () => {
          if (customChoice.checked) draft.custom.add(field.key); else draft.custom.delete(field.key);
          customInput.hidden = !customChoice.checked;
          if (multiple) updateMultiple(); else if (customChoice.checked) update(customInput.value);
          if (customChoice.checked) customInput.focus();
        });
        customInput.addEventListener("input", () => {
          draft.customText[field.key] = customInput.value;
          if (multiple) updateMultiple(); else update(customInput.value);
        });
      }
    } else if (field.type === "number" || field.type === "integer") {
      const input = register(document.createElement("input")); input.type = "number"; input.id = id;
      input.step = field.type === "integer" ? "1" : "any";
      if (field.minimum !== undefined) input.min = String(field.minimum);
      if (field.maximum !== undefined) input.max = String(field.maximum);
      input.value = own(draft.answers, field.key) ? String(draft.answers[field.key]) : "";
      input.setAttribute("aria-label", field.title);
      input.addEventListener("input", () => update(input.value === "" ? undefined : Number(input.value)));
      section.append(input);
    } else {
      const input = register(document.createElement(field.secret ? "input" : "textarea")); if (field.secret) { input.type = "password"; input.autocomplete = "off"; } else input.rows = 2; input.id = id; input.maxLength = Math.min(field.maxLength ?? 65536, 65536);
      input.placeholder = field.placeholder || ""; input.setAttribute("aria-label", field.title);
      input.value = draft.answers[field.key] ?? "";
      input.addEventListener("input", () => update(input.value === "" && !field.required ? undefined : input.value));
      section.append(input);
    }
    draft.fieldNodes.set(field.key, section); form.append(section);
  }

  function renderItems() {
    const key = JSON.stringify([contextKey, items.map(item => [signature(item), item.directory, item.stale]), fresh, Boolean(action), [...inflight], [...uncertain]]);
    if (key === lastRendered) return;
    lastRendered = key;
    const focused = document.activeElement, focusedCard = focused?.closest?.("[data-question-id]");
    const focusedKey = focusedCard?.dataset.questionId, controlKey = focused?.dataset.questionControl;
    const selection = typeof focused?.selectionStart === "number" ? [focused.selectionStart, focused.selectionEnd] : null;
    const wasNearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
    const fragment = document.createDocumentFragment();
    for (const item of items) {
      const draft = draftFor(item), form = node(document, "form", "question-card");
      draft.controls.clear(); draft.fieldNodes.clear();
      form.dataset.questionId = itemKey(item); form.noValidate = true;
      const heading = node(document, "div", "question-heading");
      const title = item.title ? item.version === 3 && !item.method.startsWith("mcpServer/") ? label(document, "h3", item.title) : node(document, "h3", "", item.title) : label(document, "h3", "OpenCode has a question");
      title.tabIndex = -1; title.dataset.questionControl = "title";
      heading.append(title); form.append(heading);
      if (item.sessionID !== context.sessionID) form.append(label(document, "p", "Question from a subagent in this conversation", "question-origin"));
      const disabled = !eligible() || !fresh || item.stale === true || Boolean(action) || inflight.has(identity(item)) || item.unsupported === true;
      if (item.unsupported) form.append(label(document, "p", "Complete this request in the local Codex application.", "question-help"));
      if (item.blocking === false) form.append(label(document, "p", "Codex can continue working while you answer.", "question-help"));
      if (item.reviewUnavailable) form.append(label(document, "p", "The complete file changes could not be loaded. Approve them in Codex locally, or decline this request here.", "question-help"));
      if (item.review) { const details = node(document, "details", "question-review"); details.open = true; details.append(label(document, "summary", "Requested action"), node(document, "pre", "", item.review)); form.append(details); }
      for (const field of item.fields) addField(form, item, field, draft, disabled);
      updateConditions(item, draft);
      const error = label(document, "p", draft.error || "", "question-error"); error.hidden = !draft.error; error.setAttribute("role", "alert");
      form.append(error);
      const buttons = node(document, "div", "question-actions");
      const cancel = label(document, "button", "Cancel question", "button ghost"); cancel.type = "button"; cancel.disabled = disabled; cancel.hidden = item.version === 3 && !item.cancellable; cancel.dataset.questionControl = "cancel";
      const submit = label(document, "button", action?.id === itemKey(item) ? "Sending…" : uncertain.has(identity(item)) ? "Send answer again" : "Send answer", "button primary");
      submit.type = "submit"; submit.disabled = disabled; submit.dataset.questionControl = "submit";
      cancel.addEventListener("click", () => { void mutate(itemKey(item), "cancel"); });
      form.addEventListener("submit", event => {
        event.preventDefault();
        try { questionAnswers(item, draft.answers); draft.error = null; }
        catch (errorValue) { draft.error = errorValue.message; bindText(error, draft.error); error.hidden = false; return; }
        void mutate(itemKey(item), "reply");
      });
      buttons.append(cancel, submit); form.append(buttons);
      if (uncertain.has(identity(item))) form.append(label(document, "p", "The previous reply was not confirmed. Review the current question before explicitly sending again.", "question-help"));
      if (item.fields.some(field => field.hidden && field.required && !own(draft.answers, field.key))) form.append(label(document, "p", "A required hidden field has no default. Complete this request in the local OpenCode application.", "question-help"));
      fragment.append(form);
    }
    list.replaceChildren(fragment);
    if (focusedKey && controlKey) {
      const card = [...list.children].find(element => element.dataset.questionId === focusedKey);
      const next = [...(card?.querySelectorAll("[data-question-control]") || [])].find(element => element.dataset.questionControl === controlKey);
      if (next && !next.disabled && !next.closest("[hidden]")) {
        next.focus({ preventScroll: true }); if (selection && typeof next.setSelectionRange === "function") next.setSelectionRange(...selection);
      }
    }
    if (wasNearBottom && items.length) scroll.scrollTop = scroll.scrollHeight;
  }

  function render() {
    if (destroyed) return;
    const availability = !context ? null : !context.online ? "Reconnect this computer to answer pending questions."
      : !supportsQuestions(context.connectorVersion) ? "Update this computer's MiniCodeBridge connector to 0.1.6 or newer to answer OpenCode questions." : null;
    const text = serviceText(availability || currentNotice || (partial ? "Some subagent questions could not be checked. Refresh or check OpenCode locally for other worktrees." : null));
    const visible = Boolean(context && active && (items.length || text));
    root.hidden = !visible; banner.hidden = !visible;
    const codex = context?.version === 3;
    bindText(document.getElementById("questions-title"), codex ? "Codex questions and approvals" : "OpenCode questions");
    bindText(status, codex ? waiting() ? "Codex is waiting for your answer" : "Codex questions and approvals" : items.length ? "OpenCode is waiting for your answer" : "OpenCode questions");
    bindText(jump, items.length ? "Answer question" : "Show details");
    notice.hidden = !text; bindText(notice, text || ""); notice.classList.toggle("notice-error", noticeError && !availability);
    refresh.disabled = !eligible() || Boolean(pendingRead || action);
    root.setAttribute("aria-busy", String(Boolean(pendingRead || action)));
    renderItems(); onChange({ waiting: waiting(), count: items.length, fresh });
  }

  async function readPending(token) {
    const ctx = token.context, options = { deviceID: ctx.deviceID, signal: token.signal };
    if (ctx.version === 3) {
      const family = new Map((ctx.sessions || []).map(session => [session.id, session]));
      const belongs = id => { const seen = new Set(); while (id && !seen.has(id)) { if (id === ctx.sessionID) return true; seen.add(id); id = parentID(family.get(id)); } return false; };
      const ids = [...new Set([ctx.sessionID, ...(ctx.sessions || []).filter(session => belongs(session.id)).map(session => session.id)])];
      const found = []; let incomplete = ids.length > MAX_ANCESTRY_READS;
      for (const id of ids.slice(0, MAX_ANCESTRY_READS)) {
        if (!current(token)) return { items: [], partial: false };
        try {
          if (id !== ctx.sessionID && !codexSubscriptions.has(id)) {
            const detail = await relay(codexOperation("resume", { sessionID: id }), options);
            if (!current(token)) return { items: [], partial: false };
            family.set(id, codexSession(detail, id));
            if (!belongs(id)) continue;
            codexSubscriptions.add(id);
          }
          for (const item of codexPending(await relay(codexRPC("bridge/requests/list", { threadId: id }), options), id)) found.push(await approvalReview(item, options));
        } catch (error) {
          if (id === ctx.sessionID || error?.name === "AbortError" || error?.status === 401) throw error;
          incomplete = true;
          found.push(...token.previous.filter(item => item.sessionID === id).map(item => ({ ...item, stale: true })));
        }
      }
      return { items: found, partial: incomplete };
    }
    const parents = new Map((ctx.sessions || []).map(session => [session.id, session]));
    parents.set(ctx.sessionID, { id: ctx.sessionID });
    let reads = 0, incomplete = false;
    const failedDirectories = new Set(), unverified = new Set();
    const family = async (id, directory) => {
      const seen = new Set();
      while (id && !seen.has(id)) {
        if (id === ctx.sessionID) return true;
        seen.add(id);
        let session = parents.get(id);
        if (!session) {
          if (++reads > MAX_ANCESTRY_READS) { incomplete = true; return null; }
          try { session = sessionInfo(await relay(operation(ctx.version, "session", { sessionID: id, directory }), options), id); parents.set(id, session); }
          catch (error) { if (error?.name === "AbortError" || error?.status === 401) throw error; incomplete = true; return null; }
        }
        id = parentID(session);
      }
      return false;
    };
    const knownFamily = id => {
      const seen = new Set();
      while (id && !seen.has(id)) { if (id === ctx.sessionID) return true; seen.add(id); id = parentID(parents.get(id)); }
      return false;
    };
    const directories = [...new Set([ctx.directory || "", ...(ctx.sessions || []).filter(session => knownFamily(session.id)).map(session => session.directory || session.location?.directory).filter(Boolean)])];
    if (directories.length > MAX_DIRECTORIES) incomplete = true;
    const found = new Map();
    if (ctx.version === 2) {
      const response = await relay(questionOperation(2, "list", { sessionID: ctx.sessionID }), options);
      for (const item of pendingQuestions(2, response, [ctx.sessionID])) found.set(itemKey(item), { ...item, directory: ctx.directory });
    }
    for (const directory of directories.slice(0, MAX_DIRECTORIES)) {
      if (ctx.version === 2 && !directory) continue;
      if (!current(token)) return { items: [], partial: false };
      let candidates;
      try {
        const response = await relay(questionOperation(ctx.version, ctx.version === 2 ? "location-list" : "list", { sessionID: ctx.sessionID, directory }), options);
        candidates = questionList(ctx.version, response);
      } catch (error) {
        if (ctx.version === 1 && directory === ctx.directory) throw error;
        if (error?.name === "AbortError" || error?.status === 401) throw error;
        incomplete = true; failedDirectories.add(directory); continue;
      }
      for (const item of candidates) {
        if (found.has(itemKey(item))) continue;
        const belongs = await family(item.sessionID, directory);
        if (belongs === true) found.set(itemKey(item), { ...questionInfo(ctx.version, item, item.sessionID), directory });
        else if (belongs === null) unverified.add(itemKey(item));
      }
    }
    for (const old of token.previous) {
      if (!found.has(itemKey(old)) && (failedDirectories.has(old.directory) || unverified.has(itemKey(old)) || !directories.slice(0, MAX_DIRECTORIES).includes(old.directory))) {
        found.set(itemKey(old), { ...old, stale: true });
      }
    }
    return { items: [...found.values()], partial: incomplete };
  }

  async function approvalReview(item, options) {
    if (!item.needsReview) return item;
    const p = item.original.params;
    try { return codexApprovalReview(item, await relay(codexRPC("thread/items/read", { threadId: item.sessionID, turnId: p.turnId, itemIds: [p.itemId] }), options)); }
    catch (error) { if (error?.name === "AbortError" || error?.status === 401) throw error; return codexApprovalReview(item, null); }
  }

  function errorMessage(error) {
    if (error instanceof QuestionContractError) return error.message;
    if ([403, 404, 405, 501].includes(error?.status)) return "OpenCode questions are unavailable. Update the connector and check the local OpenCode version.";
    return "Pending questions could not be refreshed. Your answers are kept; refresh before submitting.";
  }

  function load() {
    if (!eligible()) { render(); return Promise.resolve(false); }
    if (action) return Promise.resolve(false);
    if (pendingRead) return pendingRead.promise;
    stopTimer();
    const token = { generation, contextKey, context: { ...context, sessions: [...(context.sessions || [])] }, previous: [...items], signal: readAbort.signal, promise: null };
    pendingRead = token;
    token.promise = (async () => {
      try {
        const result = await readPending(token);
        if (!current(token) || pendingRead !== token) return false;
        const previous = new Map(items.map(item => [itemKey(item), item]));
        items = result.items; partial = result.partial; fresh = true; announce();
        for (const [key, item] of previous) if (!items.some(value => itemKey(value) === key)) {
          uncertain.delete(identity(item)); drafts.delete(identity(item));
        }
        return true;
      } catch (error) {
        if (!current(token) || pendingRead !== token) return false;
        fresh = false; announce(errorMessage(error), true); return false;
      } finally {
        if (pendingRead === token) { pendingRead = null; render(); schedule(); }
      }
    })();
    render(); return token.promise;
  }

  async function mutate(id, kind) {
    const item = items.find(value => itemKey(value) === id);
    if (!eligible() || !fresh || action || !item || item.unsupported || item.stale === true || inflight.has(identity(item))) return;
    // A read started before this action cannot restore a request after it settles.
    generation++; readAbort.abort(); readAbort = new AbortController(); pendingRead = null;
    const ctx = { ...context }, token = { generation, contextKey, context: ctx, signal: readAbort.signal, id, dispatched: false };
    const key = identity(item), draft = draftFor(item);
    let body;
    try { if (kind === "reply") body = questionAnswers(item, draft.answers); }
    catch (error) { draft.error = error.message; lastRendered = ""; render(); return; }
    stopTimer(); action = token; announce(); render();
    const valid = () => current(token) && action === token;
    const readDetail = async () => {
      if (ctx.version === 3) {
        const found = codexPending(await relay(codexRPC("bridge/requests/list", { threadId: item.sessionID }), { deviceID: ctx.deviceID, signal: token.signal }), item.sessionID).find(value => value.id === item.id);
        return { item: found ? await approvalReview(found, { deviceID: ctx.deviceID, signal: token.signal }) : null, pending: Boolean(found) };
      }
      if (ctx.version === 2) return questionDetail(await relay(questionOperation(2, "detail", { sessionID: item.sessionID, questionID: item.id }), { deviceID: ctx.deviceID, signal: token.signal }), item.sessionID, item.id);
      const candidates = pendingQuestions(1, await relay(questionOperation(1, "list", { sessionID: item.sessionID, directory: item.directory }), { deviceID: ctx.deviceID, signal: token.signal }), [item.sessionID]);
      const found = candidates.find(value => value.id === item.id);
      return { item: found, pending: Boolean(found) };
    };
    const remove = () => { items = items.filter(value => itemKey(value) !== id); drafts.delete(key); uncertain.delete(key); };
    try {
      if (item.sessionID !== ctx.sessionID) {
        let owner = item.sessionID, steps = 0;
        const seen = new Set();
        while (owner && owner !== ctx.sessionID && !seen.has(owner) && steps++ < MAX_ANCESTRY_READS) {
          seen.add(owner);
          const result = await relay(ctx.version === 3 ? codexOperation("session", { sessionID: owner }) : operation(ctx.version, "session", { sessionID: owner, directory: item.directory }), { deviceID: ctx.deviceID, signal: token.signal });
          const detail = ctx.version === 3 ? codexSession(result, owner) : sessionInfo(result, owner);
          if (!valid()) return;
          owner = parentID(detail);
        }
        if (owner !== ctx.sessionID) { remove(); announce("This question no longer belongs to the selected conversation. Refresh to see its current questions."); return; }
      }
      const before = await readDetail();
      if (!valid()) return;
      if (!before.pending) { remove(); announce("This question was already answered or cancelled in OpenCode."); return; }
      if (signature(before.item) !== signature(item)) {
        items = items.map(value => itemKey(value) === id ? { ...before.item, directory: item.directory } : value);
        announce("The question changed in OpenCode. Review its current fields before answering."); return;
      }
      if (kind === "cancel" && !await confirm("Cancel this question?", ctx.version === 3 ? "Codex will receive a cancellation for this request. The asking tool may stop or choose another action." : "OpenCode will receive a cancellation for this request. The asking tool may stop or choose another action.", "Cancel question")) return;
      if (!valid()) return;
      token.dispatched = true; inflight.add(key); uncertain.add(key); render();
      const acknowledgement = await relay(ctx.version === 3 ? codexQuestionOperation(item, body, kind === "cancel") : questionOperation(ctx.version, kind, { sessionID: item.sessionID, questionID: item.id, directory: item.directory, body }), { deviceID: ctx.deviceID, signal: token.signal });
      if (!valid()) return;
      if (ctx.version === 3 ? acknowledgement?.resolved !== true || acknowledgement?.delivery !== "sent" : ctx.version === 1 ? acknowledgement !== true : acknowledgement !== "" && acknowledgement !== null) throw new QuestionContractError("OpenCode did not confirm the question response.");
      remove(); announce(ctx.version === 3 ? kind === "reply" ? "Answer forwarded to Codex." : "Cancellation forwarded to Codex." : kind === "reply" ? "Answer sent to OpenCode." : "Question cancelled in OpenCode.");
      onResolved({ deviceID: ctx.deviceID, sessionID: item.sessionID, version: ctx.version });
    } catch (error) {
      if (!valid()) return;
      if (!token.dispatched && error?.status === 404) { remove(); fresh = true; announce("This question was already answered or cancelled in OpenCode."); }
      else if (!token.dispatched) { fresh = false; announce(errorMessage(error), true); }
      else if ([400, 413, 422].includes(error?.status)) {
        uncertain.delete(key); fresh = true;
        announce("OpenCode did not accept this answer. Check the required fields and requested format, then try again.", true);
      }
      else {
        fresh = false; announce("The reply could not be confirmed. Checking OpenCode without repeating it…", true); render();
        try {
          const after = await readDetail();
          if (!valid()) return;
          if (!after.pending) { remove(); announce("OpenCode has resolved this question. The request was not repeated."); onResolved({ deviceID: ctx.deviceID, sessionID: item.sessionID, version: ctx.version }); }
          else {
            items = items.map(value => itemKey(value) === id ? { ...after.item, directory: item.directory } : value);
            announce("The previous reply was not confirmed. Review the current question before explicitly sending again.", true);
          }
          fresh = true;
        } catch { if (valid()) announce("The reply could not be confirmed. Refresh successfully before explicitly trying again.", true); }
      }
    } finally {
      inflight.delete(key);
      if (action === token) { action = null; lastRendered = ""; render(); schedule(); }
    }
  }

  function setContext(value) {
    const key = value?.deviceID && value?.sessionID ? JSON.stringify([value.deviceID, value.version, value.sessionID, value.directory]) : "";
    const changed = key !== contextKey;
    const availabilityChanged = context?.online !== value?.online || context?.connectorVersion !== value?.connectorVersion;
    context = key ? value : null; contextKey = key;
    if (changed || availabilityChanged) invalidate(changed);
    render();
    if ((changed || availabilityChanged) && eligible()) void load();
  }
  function setActive(value) {
    if (active === Boolean(value)) return;
    active = Boolean(value); invalidate(); render(); if (eligible()) void load();
  }
  listen(refresh, "click", () => { void load(); });
  listen(jump, "click", () => {
    root.scrollIntoView?.({ block: "nearest" });
    (root.querySelector(".question-card h3") || refresh).focus({ preventScroll: true });
  });
  listen(document, "mcb:languagechange", () => { lastRendered = ""; render(); });
  listen(document, "visibilitychange", () => { invalidate(); render(); if (eligible()) void load(); });
  render();
  return { setContext, setActive, load, waiting, destroy() { invalidate(true); destroyed = true; for (const remove of listeners) remove(); } };
}
