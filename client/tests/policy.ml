// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
import bridge.policy as policy
import std.test as test

function repeatText(value, count)
  result = ""
  index = 0
  while index < count
    result = result + value
    index = index + 1
  end while
  return result
end function

function main(args)
  // One original message is readable so its own attachments can be shown.
  // Everything else in the message area keeps its existing shape.
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message/msg_answer"), true, "v2 single message remains readable")
  test.assertEqual(policy.allowed("GET", "/session/ses_fixture/message/msg_answer?directory=C%3A%5CProjects%5CWork"), true, "v1 single message keeps its original directory")
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message"), true, "message collections stay readable")
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message?order=desc&limit=50"), true, "paged message collections stay readable")

  test.assertEqual(policy.allowed("POST", "/api/session/ses_fixture/message/msg_answer"), false, "the single-message route is read-only")
  test.assertEqual(policy.allowed("DELETE", "/session/ses_fixture/message/msg_answer"), false, "the single-message route cannot be deleted")
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message/msg_"), false, "an empty message identity is rejected")
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message/answer"), false, "identities must keep their original prefix")
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message/msg_answer/parts"), false, "the single-message route has no subpaths")
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message/msg_answer/"), false, "a trailing segment is not the original route")
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message/msg_answer%20"), false, "encoded identities are rejected")
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message/msg_answer?limit=50"), false, "v2 keeps no query on the single message")
  test.assertEqual(policy.allowed("GET", "/session/ses_fixture/message/msg_answer?limit=50"), false, "v1 accepts only its directory parameter")
  test.assertEqual(policy.allowed("GET", "/api/session/ses_fixture/message/" + "msg_" + repeatText("a", 125)), false, "oversized identities are rejected")

  // The connector removes base64 payloads from relayed bodies. It must skip
  // that removal for exactly the accepted single-message route.
  test.assertEqual(policy.messageDetail("GET", "/api/session/ses_fixture/message/msg_answer"), true, "v2 detail payloads stay intact")
  test.assertEqual(policy.messageDetail("GET", "/session/ses_fixture/message/msg_answer?directory=C%3A%5CWork"), true, "v1 detail payloads stay intact with their directory")
  test.assertEqual(policy.messageDetail("GET", "/api/session/ses_fixture/message"), false, "collections still lose their payloads")
  test.assertEqual(policy.messageDetail("GET", "/api/session/ses_fixture/message?limit=50"), false, "collection queries never keep payloads")
  test.assertEqual(policy.messageDetail("POST", "/api/session/ses_fixture/message/msg_answer"), false, "only reads skip payload removal")
  test.assertEqual(policy.messageDetail("GET", "/api/session/ses_fixture/message/msg_answer?limit=50"), false, "unaccepted queries never keep payloads")
  test.assertEqual(policy.messageDetail("GET", "/session/ses_fixture/message/msg_answer?limit=50"), false, "v1 accepts only its directory parameter here too")
  test.assertEqual(policy.messageDetail("GET", "/api/session/ses_fixture/message/msg_answer/parts"), false, "subpaths never keep payloads")
end function
