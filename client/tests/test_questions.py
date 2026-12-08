"""Actual native question/form relay against local, controlled OpenCode fixtures."""

from __future__ import annotations

import contextlib
import http.server
import json
import os
import threading
import unittest
from urllib.parse import urlsplit

import test_security as wire


@contextlib.contextmanager
def local_questions(answer):
    observed = []

    class OpenCode(http.server.BaseHTTPRequestHandler):
        def forward(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            observed.append((self.command, self.path, raw))
            status, value = answer(self.command, self.path, raw)
            payload = b"" if value is None else json.dumps(value, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        do_GET = forward
        do_POST = forward
        do_DELETE = forward

        def log_message(self, *_args):
            pass

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), OpenCode) as upstream:
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        try:
            yield upstream.server_port, observed
        finally:
            upstream.shutdown()
            thread.join()


@unittest.skipUnless(os.name == "posix" and os.environ.get("MCB_NATIVE_CLIENT"),
                     "Set MCB_NATIVE_CLIENT on Linux to test the actual binary")
class NativeQuestions(unittest.TestCase):
    run_peer = wire.NativeSecurity.run_peer

    def request(self, peer, method, path, body=None, *, status=200, request_id="question_request"):
        payload = json.dumps({"type": "request", "id": request_id, "method": method,
                              "path": path, "body": body}, ensure_ascii=False).encode()
        peer.sendall(wire.encoded(payload))
        kind, raw = wire.receive(peer)
        self.assertEqual(kind, 1)
        result = json.loads(raw)
        self.assertEqual(result["id"], request_id)
        self.assertEqual(result["status"], status, (method, path, result))
        return result["body"]

    def test_v1_original_request_identity_answers_and_rejection(self):
        pending = {key: {"id": key, "sessionID": "ses_original", "questions": [
            {"question": "Publish?", "header": "Target", "options": [
                {"label": "Yes", "description": "Use this target"}], "custom": True}
        ]} for key in ("que_reply", "que_reject")}
        submitted = []

        def answer(method, target, raw):
            path = urlsplit(target).path
            if method == "GET" and path == "/question":
                return 200, list(pending.values())
            request_id = path.split("/")[2]
            if request_id not in pending:
                return 404, {"name": "NotFoundError"}
            if method == "POST" and path.endswith("/reply"):
                submitted.append((request_id, json.loads(raw)["answers"]))
            elif method != "POST" or not path.endswith("/reject"):
                return 405, {}
            del pending[request_id]
            return 200, True

        directory = "?directory=C%3A%5CWork%20Files"
        body = json.dumps({"answers": [["Yes", "Eigene Antwort\nGrüße 🌍"], []]}, ensure_ascii=False)
        with local_questions(answer) as (port, observed):
            def exchange(peer):
                records = json.loads(self.request(peer, "GET", "/question" + directory))
                self.assertEqual([item["id"] for item in records], ["que_reply", "que_reject"])
                self.assertTrue(json.loads(self.request(peer, "POST", "/question/que_reply/reply" + directory, body)))
                remaining = json.loads(self.request(peer, "GET", "/question" + directory))
                self.assertEqual([item["id"] for item in remaining], ["que_reject"])
                self.assertTrue(json.loads(self.request(peer, "POST", "/question/que_reject/reject" + directory)))
                self.assertEqual(json.loads(self.request(peer, "GET", "/question" + directory)), [])
                self.request(peer, "POST", "/question/que_reply/reply" + directory, body, status=404)

            self.run_peer(exchange, opencode_port=port)
        self.assertEqual(submitted, [("que_reply", [["Yes", "Eigene Antwort\nGrüße 🌍"], []])])
        self.assertEqual(observed[1], ("POST", "/question/que_reply/reply" + directory, body.encode()))
        self.assertEqual(observed[3], ("POST", "/question/que_reject/reject" + directory, b""))

    def test_v2_typed_form_relay_enforces_policy_without_portal_validation(self):
        base = "/api/session/ses_original/form"
        record = {"id": "frm_original", "sessionID": "ses_original", "title": "Choose", "fields": []}

        def answer(method, target, _raw):
            if method == "GET":
                if urlsplit(target).path in {base, "/api/form"}:
                    return 200, {"data": [record]}
                return 200, {"data": {"info": record, "status": "pending"}}
            return 204, None

        original = '{"answer":{"choice":"Ja","text":"Grüße 🌍\\n\\t","multi":["A","B"],"enabled":false,"ratio":1.25,"small":1e-3,"edge":900719925474099100e-2}}'
        accepted = [
            ("GET", "/api/form?location%5Bdirectory%5D=C%3A%5CWork", None),
            ("GET", base, None),
            ("GET", base + "/frm_original", None),
            ("POST", base + "/frm_original/reply", original),
            ("DELETE", base + "/frm_original", None),
        ]
        denied = [
            ("GET", "/api/session/global/form", None, 403),
            ("GET", base + "?directory=%2Fwork", None, 403),
            ("GET", "/api/form?directory=%2Fwork", None, 403),
            ("GET", "/api/form?location%5Bdirectory%5D=%20", None, 403),
            ("POST", base, "{}", 403),
            ("POST", base + "/que_original/reply", original, 403),
            ("POST", base + "/frm_%61/reply", original, 403),
            ("DELETE", base + "/frm_original?message=override", None, 403),
            ("DELETE", base + "/frm_original", "{}", 400),
            ("POST", "/question/que_original/reject", "{}", 400),
            ("POST", "/question/que_original/reply", '{"answers":[[true]]}', 400),
            ("POST", base + "/frm_original/reply", '{"answer":{"value":null}}', 400),
            ("POST", base + "/frm_original/reply", '{"answer":{"value":{"command":"override"}}}', 400),
            ("POST", base + "/frm_original/reply", '{"answer":{},"permission":"always"}', 400),
            ("POST", base + "/frm_original/reply", '{"answer":{"x":1,"\\u0078":2}}', 400),
            ("POST", base + "/frm_original/reply", '{"answer":{"value":9007199254740991.1}}', 400),
            ("POST", base + "/frm_original/reply", '{"answer":{"value":1e309}}', 400),
        ]
        with local_questions(answer) as (port, observed):
            def exchange(peer):
                for index, (method, path, body, status) in enumerate(denied):
                    with self.subTest(method=method, path=path, body=body):
                        self.request(peer, method, path, body, status=status, request_id=f"denied_{index}")
                for index, (method, path, body) in enumerate(accepted):
                    result = self.request(peer, method, path, body,
                                          status=200 if method == "GET" else 204,
                                          request_id=f"allowed_{index}")
                    if method == "GET":
                        self.assertIn("data", json.loads(result))
                    else:
                        self.assertEqual(result, "")

            self.run_peer(exchange, opencode_port=port)
        self.assertEqual(observed, [(method, path, (body or "").encode()) for method, path, body in accepted],
                         "Denied forms must never reach OpenCode; accepted answers must remain byte-identical")


if __name__ == "__main__":
    unittest.main()
