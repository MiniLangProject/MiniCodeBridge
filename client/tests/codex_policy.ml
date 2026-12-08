// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
import bridge.json as json
import bridge.codex_policy as codexpolicy
import std.test as test
import std.string as strings

function document(text)
  return json.parse(text, 16384, true)
end function

function permits(method, text)
  return codexpolicy.allowed(method, document(text))
end function

function callback(method, request, response)
  return codexpolicy.validResponse(method, document(request), document(response))
end function

function main(args)
  for each method in ["config/read", "account/login/start", "account/read", "command/exec", "process/spawn", "thread/shellCommand", "environment/add", "project/delete", "thread/fork", "modelProvider/config/write", "permissions/update"]
    test.assertEqual(permits(method, "{}"), false, "arbitrary Codex method denied " + method)
  end for
  test.assertEqual(permits("bridge/status", "{}"), true, "local service status")
  test.assertEqual(permits("bridge/status", "{\"command\":\"alternate runtime\"}"), false, "browser cannot choose process")
  test.assertEqual(permits("thread/list", "{\"projectId\":null,\"modelProviders\":[],\"sourceKinds\":[\"cli\",\"appServer\"],\"currentAccountOnly\":true,\"cursor\":\"opaque /=+ cursor\"}"), true, "original listing scope and cursor")
  test.assertEqual(permits("thread/list", "{\"sourceKinds\":[\"cli\",\"cli\"]}"), false, "duplicate source filter denied")
  test.assertEqual(permits("thread/list", "{\"parentThreadId\":\"a\",\"ancestorThreadId\":\"b\"}"), false, "conflicting ancestry filters denied")
  test.assertEqual(permits("thread/list", "{\"projectId\":\"../other\"}"), false, "ID cannot become path")
  test.assertEqual(permits("thread/list", "{\"limit\":true}"), false, "boolean is not a page limit")
  test.assertEqual(permits("thread/list", "{\"limit\":501}"), false, "bounded page")
  test.assertEqual(permits("thread/list", "{\"limit\":1.0}"), false, "decimal page cannot alter wire type")
  test.assertEqual(permits("project/list", "{\"sortDirection\":\"desc\"}"), false, "project direction requires key")
  test.assertEqual(permits("project/list", "{\"sortKey\":\"recencyAt\",\"sortDirection\":\"desc\"}"), true, "canonical project order")
  test.assertEqual(permits("thread/resume", "{\"threadId\":\"01944483-0300-7010-9100-000000000001\",\"excludeTurns\":true}"), true, "UUID identity resumed without replacement runtime")
  for each addition in ["\"cwd\":\"/other\"", "\"environments\":[]", "\"modelProvider\":\"other\"", "\"permissions\":\"danger-full-access\"", "\"approvalPolicy\":\"never\"", "\"path\":\"/secret-rollout\"", "\"history\":[]"]
    test.assertEqual(permits("thread/resume", "{\"threadId\":\"original\"," + addition + "}"), false, "resume cannot replace execution context")
    test.assertEqual(permits("turn/start", "{\"threadId\":\"original\",\"input\":[{\"type\":\"text\",\"text\":\"continue\"}]," + addition + "}"), false, "prompt cannot replace execution context")
  end for
  test.assertEqual(permits("thread/start", "{}"), false, "new thread requires explicit directory")
  test.assertEqual(permits("thread/start", "{\"cwd\":\"relative\"}"), false, "new local directory is absolute")
  test.assertEqual(permits("thread/start", "{\"projectId\":\"project-original\"}"), false, "project assignment is not a working directory")
  test.assertEqual(permits("thread/start", "{\"cwd\":\"/work/Grüße\",\"projectId\":\"project-original\"}"), true, "explicit local path and original project")
  test.assertEqual(permits("thread/start", "{\"cwd\":\"C:\\\\Work\"}"), true, "Windows absolute path")
  for each directory in ["//remote/share", "\\\\host\\share", "ssh://host/project", "/work/ssh://host"]
    test.assertEqual(codexpolicy.allowed("thread/start", json.Object(["cwd"], [directory])), false, "new local creation excludes remote path syntax")
  end for
  test.assertEqual(permits("project/read", "{\"projectId\":null}"), false, "reading a project requires its original ID")
  test.assertEqual(permits("turn/start", "{\"threadId\":\"original\",\"input\":[{\"type\":\"text\",\"text\":\"Grüße 🌍\\nnext\",\"text_elements\":[]}] }"), true, "Unicode plain prompt preserved")
  test.assertEqual(permits("turn/start", "{\"threadId\":\"original\",\"input\":[{\"type\":\"localImage\",\"path\":\"/secret\"}]}"), false, "cannot attach local file")
  test.assertEqual(permits("turn/start", "{\"threadId\":\"original\",\"input\":[{\"type\":\"text\",\"text\":\"hello\",\"text_elements\":[{\"type\":\"file\"}]}]}"), false, "cannot forge text metadata")
  test.assertEqual(permits("turn/interrupt", "{\"threadId\":\"original\"}"), false, "stop requires original active turn")
  test.assertEqual(permits("turn/steer", "{\"threadId\":\"original\",\"input\":[{\"type\":\"text\",\"text\":\"hi\"}]}"), false, "steer requires active-turn precondition")
  test.assertEqual(permits("thread/items/read", "{\"threadId\":\"original\",\"turnId\":\"turn\",\"itemIds\":[\"item\"]}"), true, "original approval item inspection")
  test.assertEqual(permits("thread/items/read", "{\"threadId\":\"original\",\"turnId\":\"turn\",\"itemIds\":[]}"), false, "empty item selection denied")
  test.assertEqual(permits("thread/items/read", "{\"threadId\":\"original\",\"turnId\":\"turn\",\"itemIds\":[\"item\",\"item\"]}"), false, "duplicate item identities rejected")
  test.assertEqual(permits("bridge/requests/respond", "{\"threadId\":\"original\",\"requestId\":\"cr_token\",\"response\":{\"action\":\"accept\",\"content\":{\" \":true}}}"), false, "form response keys cannot be only spaces")
  large = json.Object(["threadId", "input"], ["original", [json.Object(["type", "text"], ["text", decode(bytes(1048576, 97))])]])
  test.assertEqual(codexpolicy.allowed("turn/start", large), false, "whole parameters include JSON overhead")

  request = "{\"threadId\":\"original\",\"turnId\":\"turn\",\"itemId\":\"item\",\"isBlocking\":true,\"questions\":[{\"id\":\"choice\",\"question\":\"Choose\",\"header\":\"Choice\",\"isOther\":false,\"options\":[{\"label\":\"Original option\",\"description\":\"Keep me\"}]}]}"
  test.assertEqual(callback("item/tool/requestUserInput", request, "{\"answers\":{\"choice\":{\"answers\":[\"Original option\"]}}}"), true, "answers preserve source labels")
  test.assertEqual(callback("item/tool/requestUserInput", request, "{\"answers\":{\"other-question\":{\"answers\":[\"Original option\"]}}}"), false, "answer cannot switch question ID")
  test.assertEqual(callback("item/tool/requestUserInput", request, "{\"answers\":{\"choice\":{\"answers\":[\"invented\"]}}}"), false, "no invented option when custom disabled")
  test.assertEqual(callback("item/tool/requestUserInput", request, "{\"answers\":{}}"), false, "do not infer cancellation from missing answers")
  test.assertEqual(callback("item/tool/requestUserInput", request, "{\"decision\":\"accept\"}"), false, "callback response type is bound to original method")
  custom = "{\"questions\":[{\"id\":\"private-text\",\"isOther\":true,\"isSecret\":true,\"options\":[]}]}"
  test.assertEqual(callback("item/tool/requestUserInput", custom, "{\"answers\":{\"private-text\":{\"answers\":[\"Grüße 🌍\\n\\t\"]}}}"), true, "custom text remains exact")
  for each method in ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]
    test.assertEqual(callback(method, "{}", "{\"decision\":\"accept\"}"), true, "single approval")
    test.assertEqual(callback(method, "{}", "{\"decision\":\"acceptForSession\"}"), false, "no blanket approvals")
    test.assertEqual(callback(method, "{\"availableDecisions\":[\"decline\",\"cancel\"]}", "{\"decision\":\"accept\"}"), false, "respect original decision capabilities")
    test.assertEqual(callback(method, "{}", "{\"decision\":{\"acceptWithExecpolicyAmendment\":{\"execpolicy_amendment\":[\"rm\"]}}}"), false, "no policy amendments")
  end for
  test.assertEqual(callback("item/permissions/requestApproval", "{}", "{\"permissions\":{},\"scope\":\"turn\"}"), true, "explicit empty denial")
  test.assertEqual(callback("item/permissions/requestApproval", "{}", "{\"permissions\":{\"network\":{\"enabled\":true}}}"), false, "browser cannot grant permissions")
  test.assertEqual(callback("item/permissions/requestApproval", "{}", "{\"permissions\":{},\"scope\":\"session\"}"), false, "no persistent permission scope")
  form = "{\"mode\":\"form\",\"requestedSchema\":{\"type\":\"object\",\"properties\":{\"choice\":{\"type\":\"string\",\"enum\":[\"one\",\"two\"]},\"ratio\":{\"type\":\"number\"}},\"required\":[\"choice\"]}}"
  test.assertEqual(callback("mcpServer/elicitation/request", form, "{\"action\":\"accept\",\"content\":{\"choice\":\"one\",\"ratio\":1.25e-2}}"), true, "typed form exact decimal")
  test.assertEqual(callback("mcpServer/elicitation/request", form, "{\"action\":\"accept\",\"content\":{\"choice\":\"other\"}}"), false, "form enum is authoritative")
  test.assertEqual(callback("mcpServer/elicitation/request", form, "{\"action\":\"accept\",\"content\":{}}"), false, "form required field preserved")
  test.assertEqual(callback("mcpServer/elicitation/request", form, "{\"action\":\"accept\",\"content\":{\"choice\":\"one\",\"unknown\":\"injected\"}}"), false, "form has no extra fields")
  test.assertEqual(callback("mcpServer/elicitation/request", form, "{\"action\":\"decline\",\"content\":null}"), true, "form explicit decline")
  for each mode in ["form", "openai/form", "openaiForm"]
    primitive = "{\"mode\":" + json.quote(mode) + ",\"requestedSchema\":{\"$schema\":\"https://json-schema.org/draft/2020-12/schema\",\"type\":\"object\",\"properties\":{\"answer\":{\"type\":\"boolean\"}},\"required\":[\"answer\"]}}"
    test.assertEqual(callback("mcpServer/elicitation/request", primitive, "{\"action\":\"accept\",\"content\":{\"answer\":false}}"), true, "primitive schema mode " + mode)
  end for
  complex = "{\"mode\":\"openai/form\",\"requestedSchema\":{\"type\":\"object\",\"properties\":{\"answer\":{\"type\":\"object\",\"properties\":{\"hidden\":{\"type\":\"string\"}}}}}}"
  test.assertEqual(callback("mcpServer/elicitation/request", complex, "{\"action\":\"accept\",\"content\":{\"answer\":\"flattened\"}}"), false, "complex schema cannot be flattened into primitive values")
  test.assertEqual(callback("mcpServer/elicitation/request", "{\"mode\":\"url\"}", "{\"action\":\"accept\"}"), true, "URL acknowledgement only")
  test.assertEqual(callback("account/chatgptAuthTokens/refresh", "{}", "{\"action\":\"accept\"}"), false, "credentials never exposed as callbacks")

  rawPending = "{\"threadId\":\"original\",\"turnId\":\"turn\",\"itemId\":\"item\",\"isBlocking\":false,\"_meta\":{\"secret\":\"SECRET\"},\"questions\":[{\"id\":\"choice\",\"header\":\"Choose\",\"question\":\"Question\",\"secret\":\"SECRET\",\"isSecret\":true,\"options\":[{\"label\":\"Exact\",\"description\":\"Review\",\"credentials\":\"SECRET\"}]}]}"
  projectedPending = codexpolicy.pending("item/tool/requestUserInput", document(rawPending))
  test.assertEqual(strings.contains(codexpolicy.serialize(projectedPending), "SECRET"), false, "pending questions omit opaque metadata")
  test.assertEqual(json.get(projectedPending, "isBlocking"), false, "async questions keep their source blocking flag")
  test.assertEqual(json.get(json.get(projectedPending, "questions")[0], "isSecret"), true, "secret fields preserve password presentation")
  rawPending = "{\"threadId\":\"original\",\"itemId\":\"item\",\"command\":\"echo review-me\",\"availableDecisions\":[\"accept\",\"acceptForSession\",{\"amendment\":\"SECRET\"},\"decline\"],\"proposedExecpolicyAmendment\":[\"SECRET\"],\"networkApprovalContext\":{\"host\":\"example.com\",\"protocol\":\"https\",\"credentials\":\"SECRET\"},\"additionalPermissions\":{\"network\":{\"enabled\":true,\"token\":\"SECRET\"},\"credentials\":\"SECRET\"}}"
  projectedPending = codexpolicy.pending("item/commandExecution/requestApproval", document(rawPending))
  test.assertEqual(strings.contains(codexpolicy.serialize(projectedPending), "SECRET"), false, "approval projection omits metadata and persistent policy proposals")
  test.assertEqual(json.get(projectedPending, "command"), "echo review-me", "review retains exact command")
  test.assertEqual(len(json.get(projectedPending, "availableDecisions")), 2, "only one-time decisions shown")
  rawPending = "{\"threadId\":\"original\",\"mode\":\"openai/userVerification\",\"title\":\"Proof\",\"challenge\":\"SECRET\",\"_meta\":\"SECRET\"}"
  projectedPending = codexpolicy.pending("mcpServer/elicitation/request", document(rawPending))
  test.assertEqual(strings.contains(codexpolicy.serialize(projectedPending), "SECRET"), false, "device proof challenges stay local")
  test.assertEqual(json.get(projectedPending, "mode"), "unsupported", "unsupported callback remains visible as local action")
  rawPending = "{\"threadId\":\"original\",\"mode\":\"form\",\"requestedSchema\":{\"type\":\"object\",\"properties\":{\"nested\":{\"type\":\"object\",\"default\":{\"secret\":\"SECRET\"}}}}}"
  projectedPending = codexpolicy.pending("mcpServer/elicitation/request", document(rawPending))
  test.assertEqual(strings.contains(codexpolicy.serialize(projectedPending), "SECRET"), false, "unsupported arbitrary schema metadata stays local")
  projectedPending = codexpolicy.pending("custom/providerRequest", document("{\"threadId\":\"original\",\"credentials\":\"SECRET\"}"))
  test.assertEqual(strings.contains(codexpolicy.serialize(projectedPending), "SECRET"), false, "unknown callbacks expose identity only")

  original = "{\"data\":[{\"id\":\"project\",\"name\":\"Original\",\"roots\":[{\"path\":\"/work\",\"token\":\"SECRET\"}],\"metadata\":{\"key\":\"SECRET\"},\"createdAt\":1}],\"nextCursor\":\"opaque cursor\",\"config\":\"SECRET\"}"
  projected = codexpolicy.serialize(codexpolicy.project("project/list", document(original)))
  test.assertEqual(strings.contains(projected, "SECRET"), false, "project opaque metadata remains local")
  test.assertEqual(json.get(document(projected), "nextCursor"), "opaque cursor", "project pagination preserved")
  original = "{\"thread\":{\"id\":\"thread\",\"projectId\":\"project\",\"extra\":{\"key\":\"SECRET\"},\"path\":\"SECRET\",\"environments\":[{\"environmentId\":\"remote-host\",\"cwd\":\"/remote/project\",\"runtimeWorkspaceRoots\":[\"/remote/project\"],\"credentials\":\"SECRET\"}],\"status\":{\"type\":\"active\",\"activeFlags\":[\"waitingOnUserInput\"]}},\"approvalPolicy\":{\"key\":\"SECRET\"},\"model\":\"original-model\"}"
  projected = codexpolicy.project("thread/resume", document(original))
  test.assertEqual(strings.contains(codexpolicy.serialize(projected), "SECRET"), false, "resume implementation details stay local")
  env = json.get(json.get(projected, "thread"), "environments")[0]
  test.assertEqual(json.get(env, "environmentId"), "remote-host", "remote environment identity retained")
  test.assertEqual(json.get(env, "cwd"), "/remote/project", "remote directory retains its scope")
  original = "{\"data\":[{\"id\":\"model\",\"model\":\"model\",\"displayName\":\"Original\",\"headers\":{\"key\":\"SECRET\"},\"supportedReasoningEfforts\":[{\"reasoningEffort\":\"high\",\"description\":\"More\",\"config\":\"SECRET\"}]}]}"
  test.assertEqual(strings.contains(codexpolicy.serialize(codexpolicy.project("model/list", document(original))), "SECRET"), false, "model runtime configuration removed")
  test.assertEqual(codexpolicy.serialize(document("{\"fraction\":0.125e-3,\"text\":\"Grüße 🌍\\n\"}")), "{\"fraction\":0.125e-3,\"text\":\"Grüße 🌍\\u000a\"}", "serializer retains decimal spelling and text")
  test.assertEqual(typeof(try(codexpolicy.serialize(json.Decimal("0,\"attack\":true")))), "error", "decimal wrapper cannot inject JSON")
  test.assertEqual(typeof(try(codexpolicy.project("config/read", document("{}")))), "error", "projection has independent method boundary")
  print "MiniCodeBridge Codex policy checks passed."
  return 0
end function
