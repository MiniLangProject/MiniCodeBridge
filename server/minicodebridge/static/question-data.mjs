/** Original OpenCode V1 questions and V2 forms. No inferred or synthetic answers. */
const MAX_ITEMS = 128, MAX_FIELDS = 64, MAX_OPTIONS = 128, MAX_TEXT = 65536;
const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const bytes = value => new TextEncoder().encode(value).length;
const text = (value, limit = MAX_TEXT) => typeof value === "string" && bytes(value) <= limit;
const scalar = value => text(value) || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
const safeID = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const sessionID = value => safeID(value) && value.startsWith("ses");
const own = (value, key) => Object.hasOwn(value, key);
export class QuestionContractError extends Error {}
function check(condition, message = "OpenCode returned an unsupported question format.") { if (!condition) throw new QuestionContractError(message); }
function optional(value, key, valid) { check(!own(value, key) || valid(value[key])); }

export function supportsQuestions(version) {
  const match = typeof version === "string" && /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  return Number(match[1]) > 0 || Number(match[2]) > 1 || (Number(match[2]) === 1 && Number(match[3]) >= 6);
}

function options(values, legacy = false) {
  check(Array.isArray(values) && values.length <= MAX_OPTIONS);
  const seen = new Set();
  return values.map(value => {
    check(record(value) && text(value.label) && text(legacy ? value.label : value.value));
    optional(value, "description", text);
    const id = legacy ? value.label : value.value;
    check(!seen.has(id)); seen.add(id);
    return { value: id, label: value.label, description: value.description || "" };
  });
}

function modernField(value, earlier) {
  check(record(value) && text(value.key, 128) && value.key.length > 0 && !/[\u0000-\u001f\u007f]/.test(value.key) && !earlier.has(value.key));
  check(["string", "multiselect", "number", "integer", "boolean", "external"].includes(value.type));
  for (const key of ["title", "description"]) optional(value, key, text);
  const field = { key: value.key, type: value.type, title: value.title || value.key, description: value.description || "", required: false, hidden: false, when: [] };
  if (value.type === "external") {
    check(text(value.url)); field.url = value.url; field.required = true;
  } else {
    for (const key of ["required", "hidden", "custom"]) optional(value, key, item => typeof item === "boolean");
    field.required = value.required === true; field.hidden = value.hidden === true;
    field.custom = value.custom === true;
    if (own(value, "when")) {
      check(Array.isArray(value.when) && value.when.length <= MAX_FIELDS);
      field.when = value.when.map(condition => {
        check(record(condition) && earlier.has(condition.key) && ["eq", "neq"].includes(condition.op) && scalar(condition.value));
        return { key: condition.key, op: condition.op, value: condition.value };
      });
    }
    if (value.type === "string") {
      optional(value, "placeholder", text); optional(value, "pattern", text);
      optional(value, "format", item => ["email", "uri", "date", "date-time"].includes(item));
      field.placeholder = value.placeholder || ""; field.format = value.format;
      for (const key of ["minLength", "maxLength"]) {
        optional(value, key, item => Number.isSafeInteger(item) && item >= 0);
        if (own(value, key)) field[key] = value[key];
      }
      if (own(value, "options")) field.options = options(value.options);
      optional(value, "default", text);
    } else if (value.type === "multiselect") {
      field.options = options(value.options);
      for (const key of ["minItems", "maxItems"]) {
        optional(value, key, item => Number.isSafeInteger(item) && item >= 0);
        if (own(value, key)) field[key] = value[key];
      }
      optional(value, "default", item => Array.isArray(item) && item.length <= MAX_OPTIONS && item.every(value => text(value)));
    } else if (value.type === "number" || value.type === "integer") {
      for (const key of ["minimum", "maximum", "default"]) {
        optional(value, key, item => typeof item === "number" && Number.isFinite(item) && Math.abs(item) <= Number.MAX_SAFE_INTEGER);
        if (own(value, key)) field[key] = value[key];
      }
      if (value.type === "integer" && own(value, "default")) check(Number.isSafeInteger(value.default));
    } else optional(value, "default", item => typeof item === "boolean");
    if (own(value, "default")) field.default = Array.isArray(value.default) ? [...value.default] : value.default;
  }
  earlier.add(field.key);
  return field;
}

export function questionInfo(version, value, expectedSession) {
  check(record(value) && safeID(value.id) && sessionID(value.sessionID));
  if (expectedSession !== undefined) check(value.sessionID === expectedSession, "OpenCode returned a question for a different conversation.");
  if (version === 1) {
    check(value.id.startsWith("que") && value.id.length > 3 && Array.isArray(value.questions) && value.questions.length > 0 && value.questions.length <= MAX_FIELDS);
    const fields = value.questions.map((question, index) => {
      check(record(question) && text(question.question) && text(question.header));
      optional(question, "multiple", item => typeof item === "boolean");
      optional(question, "custom", item => typeof item === "boolean");
      return { key: String(index), type: question.multiple === true ? "multiselect" : "string", title: question.header,
        description: question.question, options: options(question.options, true), custom: question.custom !== false,
        required: true, hidden: false, when: [] };
    });
    return { version, id: value.id, sessionID: value.sessionID, title: "", fields };
  }
  check(version === 2 && value.id.startsWith("frm_") && value.id.length > 4 && text(value.title) && Array.isArray(value.fields) && value.fields.length > 0 && value.fields.length <= MAX_FIELDS);
  const seen = new Set();
  return { version, id: value.id, sessionID: value.sessionID, title: value.title, fields: value.fields.map(field => modernField(field, seen)) };
}

export function questionList(version, payload) {
  const values = version === 1 ? payload : record(payload) ? payload.data : null;
  check(Array.isArray(values) && values.length <= MAX_ITEMS);
  check(values.every(record));
  // Location lists may include unrelated or temporary global forms. Their field
  // contracts must not break the selected chat; validate fields after ancestry.
  return values.filter(value => sessionID(value.sessionID));
}

export function pendingQuestions(version, payload, sessionIDs) {
  const values = version === 1 ? payload : record(payload) ? payload.data : null;
  check(Array.isArray(values) && values.length <= MAX_ITEMS);
  const allowed = new Set(sessionIDs), seen = new Set();
  const result = [];
  for (const value of values) {
    check(record(value) && safeID(value.id) && sessionID(value.sessionID));
    // V1 lists every session in the local directory instance. Never associate
    // an unrelated question with the currently selected chat.
    if (!allowed.has(value.sessionID)) {
      if (version === 1) continue;
      throw new QuestionContractError("OpenCode returned a question for a different conversation.");
    }
    const item = questionInfo(version, value, value.sessionID);
    const key = item.sessionID + ":" + item.id;
    check(!seen.has(key)); seen.add(key); result.push(item);
  }
  return result;
}

export function questionDetail(payload, expectedSession, expectedID) {
  check(record(payload) && record(payload.data));
  const item = questionInfo(2, payload.data, expectedSession);
  check(item.id === expectedID, "OpenCode returned a different question than requested.");
  const state = payload.data.state;
  check(record(state) && ["pending", "answered", "cancelled"].includes(state.status));
  if (state.status === "answered") check(record(state.answer) || state.answer === "cancelled");
  return { item, pending: state.status === "pending", cancelled: state.status === "cancelled" || state.answer === "cancelled" };
}

export function activeQuestionFields(item, answers) {
  const active = new Map();
  for (const field of item.fields) {
    const applies = field.when.every(condition => {
      if (!active.has(condition.key) || !own(answers, condition.key)) return false;
      const answer = answers[condition.key];
      const equal = Array.isArray(answer) ? answer.includes(condition.value) : answer === condition.value;
      return condition.op === "eq" ? equal : !equal;
    });
    if (applies) active.set(field.key, field);
  }
  return [...active.values()];
}

export function questionAnswers(item, draft) {
  const answer = Object.create(null);
  for (const field of activeQuestionFields(item, draft)) {
    if (!own(draft, field.key)) {
      check(!field.required, "Answer every required question before sending.");
      continue;
    }
    const value = draft[field.key];
    if (field.type === "external") check(value === true, "Confirm the external step explicitly before continuing.");
    else if (field.type === "boolean") check(typeof value === "boolean");
    else if (field.type === "number" || field.type === "integer") {
      check(typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER && (field.type !== "integer" || Number.isSafeInteger(value)), "Enter a valid number.");
      check(field.minimum === undefined || value >= field.minimum, "The answer is below the allowed minimum.");
      check(field.maximum === undefined || value <= field.maximum, "The answer is above the allowed maximum.");
    } else {
      const values = field.type === "multiselect" ? value : [value];
      check(Array.isArray(values) && values.length <= MAX_OPTIONS && values.every(item => text(item)), "The answer is too long or contains too many choices.");
      check(new Set(values).size === values.length, "Select each answer only once.");
      if (field.type === "string") {
        check(!field.required || value.length > 0, "Answer every required question before sending.");
        check(field.minLength === undefined || value.length >= field.minLength, "The answer is shorter than allowed.");
        check(field.maxLength === undefined || value.length <= field.maxLength, "The answer is longer than allowed.");
      } else {
        check(!field.required || values.length > 0, "Answer every required question before sending.");
        check(field.minItems === undefined || values.length >= field.minItems, "Select more answers before continuing.");
        check(field.maxItems === undefined || values.length <= field.maxItems, "Select fewer answers before continuing.");
      }
      if (field.options && !field.custom) check(values.every(value => field.options.some(option => option.value === value)), "Choose one of the offered answers.");
    }
    answer[field.key] = value;
  }
  const result = item.version === 1 ? { answers: item.fields.map(field => field.type === "multiselect" ? answer[field.key] : [answer[field.key]]) } : { answer };
  check(bytes(JSON.stringify(result)) <= 1024 * 1024, "The combined answers are too large to send. Shorten them and try again.");
  return result;
}

export function questionOperation(version, action, { sessionID, questionID, directory, body } = {}) {
  check(version === 1 || version === 2);
  check(safeID(sessionID) && sessionID.startsWith("ses"), "No conversation selected.");
  const modern = version === 2;
  const base = modern ? "/api/session/" + sessionID + "/form" : "/question";
  const scoped = path => modern || !directory ? path : path + "?" + new URLSearchParams({ directory });
  if (action === "location-list" && modern) {
    check(typeof directory === "string" && directory.length > 0);
    return { method: "GET", path: "/api/form?" + new URLSearchParams({ "location[directory]": directory }), body: null };
  }
  if (action === "list") return { method: "GET", path: scoped(base), body: null };
  check(safeID(questionID) && questionID.startsWith(modern ? "frm_" : "que") && questionID.length > (modern ? 4 : 3));
  if (action === "detail" && modern) return { method: "GET", path: base + "/" + questionID, body: null };
  if (action === "reply") return { method: "POST", path: scoped(base + "/" + questionID + "/reply"), body: JSON.stringify(body) };
  if (action === "cancel") return { method: modern ? "DELETE" : "POST", path: scoped(base + "/" + questionID + (modern ? "" : "/reject")), body: null };
  throw new QuestionContractError("Unsupported question action.");
}
