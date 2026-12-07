"""Actual native monitoring over a controlled peer and local OpenCode fixtures."""

from __future__ import annotations

import contextlib
import http.server
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import test_security as wire


@contextlib.contextmanager
def local_opencode(answer):
    observed = []

    class OpenCode(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            observed.append((self.path, self.headers.get("Authorization")))
            status, document = answer(self.path)
            payload = document if isinstance(document, bytes) else json.dumps(document, ensure_ascii=False).encode()
            try:
                self.send_response(status)
                self.send_header("Content-Type", "text/html; charset=utf-8" if isinstance(document, bytes) else "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                pass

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
class NativeMonitoring(unittest.TestCase):
    run_peer = wire.NativeSecurity.run_peer

    def monitor(self, peer, nonce="monitor_1"):
        peer.sendall(wire.encoded(json.dumps({"type": "monitor", "id": nonce, "schema": 1}).encode()))
        kind, raw = wire.receive(peer, maximum=98304)
        self.assertEqual(kind, 1)
        value = json.loads(raw)
        self.assertEqual(set(value), {"type", "id", "sample"})
        self.assertEqual((value["type"], value["id"]), ("telemetry", nonce))
        self.assertLessEqual(len(raw), 98304)
        return value["sample"]

    def assert_host(self, sample):
        self.assertGreater(sample["memory_total_bytes"], 0)
        self.assertGreaterEqual(sample["memory_available_bytes"], 0)
        self.assertLessEqual(sample["memory_available_bytes"], sample["memory_total_bytes"])
        physical = next(int(line.split()[1]) * 1024 for line in Path("/proc/meminfo").read_text().splitlines()
                        if line.startswith("MemTotal:"))
        self.assertEqual(sample["memory_total_bytes"], physical)

    def test_current_agents_child_identity_actual_volume_and_idle_replacement(self):
        active = True
        with tempfile.TemporaryDirectory(prefix="mcb active work ") as directory:
            def answer(target):
                path = urlsplit(target).path
                if path == "/api/info":
                    return 200, {"id": "fixture", "version": "2.fixture"}
                if path == "/api/session/active":
                    return 200, {"data": {key: {"type": "running"} for key in ("ses_parent", "ses_child")} if active else {}}
                if path in {"/api/session/ses_parent", "/api/session/ses_child"}:
                    session_id = path.rsplit("/", 1)[1]
                    return 200, {"data": {"id": session_id, "projectID": "prj_original", "title": "Original agent 🌍",
                                          "parentID": "ses_parent" if session_id == "ses_child" else None,
                                          "location": {"directory": directory},
                                          "metadata": {"credential": "PRIVATE-upstream-secret"}}}
                return 404, {}

            with local_opencode(answer) as (port, observed), patch.dict(os.environ, {"MCB_SECURITY_TEST_UNUSED_PASSWORD": "PRIVATE-local-password"}):
                def exchange(peer):
                    nonlocal active
                    first = self.monitor(peer)
                    self.assert_host(first)
                    self.assertIsNone(first["cpu_percent"])
                    self.assertIn("cpu_warming_up", first["errors"])
                    self.assertTrue(first["agents_available"] and first["agents_complete"])
                    self.assertEqual(first["agent_total"], 2)
                    self.assertEqual({row["id"] for row in first["agents"]}, {"ses_parent", "ses_child"})
                    child = next(row for row in first["agents"] if row["id"] == "ses_child")
                    self.assertEqual(child["parent_id"], "ses_parent")
                    self.assertEqual(child["project_id"], "prj_original")
                    self.assertEqual(child["directory"], directory)
                    self.assertEqual(len(first["volumes"]), 1, "Two agents on one volume must be deduplicated")
                    volume = first["volumes"][0]
                    actual = os.statvfs(directory)
                    self.assertEqual(volume["total_bytes"], actual.f_blocks * actual.f_frsize)
                    self.assertLess(abs(volume["available_bytes"] - actual.f_bavail * actual.f_frsize), 64 * 1024 * 1024)
                    self.assertNotIn("PRIVATE", json.dumps(first))
                    active = False
                    time.sleep(1.05)
                    second = self.monitor(peer, "monitor_2")
                    self.assertIsInstance(second["cpu_percent"], int)
                    self.assertTrue(0 <= second["cpu_percent"] <= 100)
                    self.assertEqual((second["agents"], second["volumes"], second["agent_total"]), ([], [], 0))
                    self.assertTrue(second["agents_complete"])
                    self.assertLessEqual(len(observed), 5, "Known version/metadata must not add repeated discovery requests")

                self.run_peer(exchange, opencode_port=port)
                self.assertTrue(all(auth and auth.startswith("Basic ") for _path, auth in observed))

    def test_v2_server_info_without_id_detects_active_map(self):
        with tempfile.TemporaryDirectory(prefix="mcb current API ") as directory:
            def answer(target):
                path = urlsplit(target).path
                if path == "/api/info":
                    # Current OpenCode ServerInfo has no required `id` field.
                    return 200, {"version": "2.4.1", "pid": 123,
                                 "urls": [f"http://127.0.0.1:{port}"], "paths": {"tmp": directory}}
                if path == "/api/session/active":
                    return 200, {"data": {"ses_current": {"type": "running"}}}
                if path == "/api/session/ses_current":
                    return 200, {"data": {"id": "ses_current", "projectID": "prj_current",
                                          "title": "Current agent", "location": {"directory": directory}}}
                return 404, {}

            with local_opencode(answer) as (port, observed):
                def exchange(peer):
                    sample = self.monitor(peer)
                    self.assert_host(sample)
                    self.assertTrue(sample["agents_available"], sample)
                    self.assertTrue(sample["agents_complete"])
                    self.assertEqual(sample["agent_total"], 1)
                    self.assertEqual([(row["id"], row["state"], row["project_id"]) for row in sample["agents"]],
                                     [("ses_current", "running", "prj_current")])
                    self.assertNotIn("opencode_unsupported", sample["errors"])

                self.run_peer(exchange, opencode_port=port)
                self.assertEqual([path for path, _auth in observed],
                                 ["/api/info", "/api/session/active", "/api/session/ses_current"])

    def test_v1_spa_html_probe_falls_back_to_available_scoped_agents(self):
        active = True
        with tempfile.TemporaryDirectory(prefix="mcb legacy SPA ") as directory:
            def answer(target):
                parsed = urlsplit(target)
                if parsed.path == "/api/info":
                    return 200, b'<!doctype html><html><body><div id="root"></div>PRIVATE-SPA-document</body></html>'
                if parsed.path == "/global/health":
                    return 200, {"healthy": True, "version": "1.fixture"}
                if parsed.path == "/project":
                    return 200, [{"id": "prj_legacy", "worktree": directory, "sandboxes": []}]
                if parsed.path == "/session/status":
                    return 200, {"ses_legacy": {"type": "busy"}, "ses_idle": {"type": "idle"}} if active else {}
                if parsed.path == "/session/ses_legacy":
                    return 200, {"id": "ses_legacy", "projectID": "prj_legacy", "directory": directory,
                                 "title": "Legacy agent"}
                return 404, {}

            with local_opencode(answer) as (port, observed):
                def exchange(peer):
                    nonlocal active
                    sample = self.monitor(peer)
                    self.assert_host(sample)
                    self.assertTrue(sample["agents_available"], sample)
                    self.assertFalse(sample["agents_complete"])
                    self.assertIsNone(sample["agent_total"], "A scoped V1 count is not a complete host total")
                    self.assertEqual([(row["id"], row["state"], row["project_id"]) for row in sample["agents"]],
                                     [("ses_legacy", "busy", "prj_legacy")])
                    self.assertIn("v1_scope_incomplete", sample["errors"])
                    self.assertNotIn("opencode_unsupported", sample["errors"])
                    self.assertNotIn("PRIVATE", json.dumps(sample))
                    active = False
                    time.sleep(1.05)
                    empty = self.monitor(peer, "monitor_2")
                    self.assertTrue(empty["agents_available"])
                    self.assertFalse(empty["agents_complete"])
                    self.assertIsNone(empty["agent_total"], "Zero observed V1 agents does not prove a global zero")
                    self.assertEqual((empty["agents"], empty["volumes"]), ([], []))
                    self.assertIn("v1_scope_incomplete", empty["errors"])

                self.run_peer(exchange, opencode_port=port)
                self.assertEqual([urlsplit(path).path for path, _auth in observed],
                                 ["/api/info", "/global/health", "/project", "/session/status", "/session/ses_legacy", "/session/status"])
                status_target = next(path for path, _auth in observed if urlsplit(path).path == "/session/status")
                self.assertEqual(parse_qs(urlsplit(status_target).query), {"directory": [directory]})

    def test_version_probe_authentication_and_server_failures_do_not_select_v1(self):
        for status in (401, 403, 500):
            with self.subTest(status=status):
                def answer(target):
                    if urlsplit(target).path == "/api/info":
                        return status, b"<!doctype html><html>PRIVATE-failure-body</html>"
                    return 200, {"healthy": True, "version": "1.fixture"}

                with local_opencode(answer) as (port, observed):
                    def exchange(peer):
                        sample = self.monitor(peer)
                        self.assert_host(sample)
                        self.assertFalse(sample["agents_available"])
                        self.assertFalse(sample["agents_complete"])
                        self.assertIsNone(sample["agent_total"])
                        self.assertEqual(sample["agents"], [])
                        self.assertIn("opencode_unavailable", sample["errors"])
                        self.assertNotIn("PRIVATE", json.dumps(sample))

                    self.run_peer(exchange, opencode_port=port)
                    self.assertEqual([path for path, _auth in observed], ["/api/info"])

    def test_v1_samples_project_and_worktree_without_claiming_global_total(self):
        with tempfile.TemporaryDirectory(prefix="mcb legacy ") as temporary:
            root = str(Path(temporary) / "root")
            sandbox = str(Path(temporary) / "other worktree")
            Path(root).mkdir()
            Path(sandbox).mkdir()

            def answer(target):
                parsed = urlsplit(target)
                directory = parse_qs(parsed.query).get("directory", [None])[0]
                if parsed.path == "/api/info":
                    return 404, {}
                if parsed.path == "/global/health":
                    return 200, {"healthy": True, "version": "1.fixture"}
                if parsed.path == "/project":
                    return 200, [{"id": "prj_original", "worktree": root, "sandboxes": [sandbox]}]
                if parsed.path == "/session/status":
                    session_id, state = ("ses_main", "busy") if directory == root else ("ses_worker", "retry")
                    return 200, {session_id: {"type": state, "attempt": 1, "message": "Do not transmit", "next": 123}}
                if parsed.path in {"/session/ses_main", "/session/ses_worker"}:
                    session_id = parsed.path.rsplit("/", 1)[1]
                    return 200, {"id": session_id, "projectID": "prj_original", "directory": directory, "title": session_id}
                return 404, {}

            with local_opencode(answer) as (port, observed):
                def exchange(peer):
                    first = self.monitor(peer)
                    self.assert_host(first)
                    self.assertTrue(first["agents_available"])
                    self.assertIsNone(first["agent_total"])
                    self.assertFalse(first["agents_complete"])
                    time.sleep(1.05)
                    second = self.monitor(peer, "monitor_2")
                    self.assertTrue(second["agents_available"])
                    self.assertFalse(second["agents_complete"])
                    self.assertIsNone(second["agent_total"])
                    self.assertIn("v1_scope_incomplete", second["errors"])
                    self.assertEqual({(row["id"], row["state"], row["directory"]) for row in second["agents"]},
                                     {("ses_main", "busy", root), ("ses_worker", "retry", sandbox)})
                    self.assertNotIn("Do not transmit", json.dumps(second))
                    self.assertEqual(len(second["volumes"]), 1)

                self.run_peer(exchange, opencode_port=port)
                self.assertTrue(any("directory=" in path and "other%20worktree" in path for path, _ in observed))

    def test_large_active_map_keeps_exact_total_but_bounds_rows_and_bulk_enrichment(self):
        with tempfile.TemporaryDirectory() as directory:
            records = [{"id": f"ses_{index}", "projectID": "prj_fixture", "location": {"directory": directory},
                        "title": "Worker"} for index in range(129)]

            def answer(target):
                path = urlsplit(target).path
                if path == "/api/info":
                    return 200, {"id": "fixture"}
                if path == "/api/session/active":
                    return 200, {"data": {record["id"]: {"type": "running"} for record in records}}
                if path == "/api/session":
                    return 200, {"data": records, "cursor": {}}
                return 404, {}

            with local_opencode(answer) as (port, observed):
                def exchange(peer):
                    sample = self.monitor(peer)
                    self.assertEqual(sample["agent_total"], 129)
                    self.assertEqual(len(sample["agents"]), 128)
                    self.assertFalse(sample["agents_complete"])
                    self.assertIn("agents_limit", sample["errors"])
                    self.assertTrue(all(row["directory"] == directory for row in sample["agents"]))
                    self.assertEqual(len(observed), 3, "Bulk metadata must replace per-agent fan-out")

                self.run_peer(exchange, opencode_port=port)

    def test_missing_or_invalid_opencode_still_reports_real_host_metrics(self):
        for response in ((404, {}), (200, {"unexpected": "shape"}),
                         (200, {"data": {}, "cursor": {"next": "more"}}),
                         (200, {"data": {}, "error": "unavailable"})):
            with self.subTest(response=response):
                def answer(target):
                    if target == "/api/info":
                        return 200, {"id": "fixture"}
                    return response

                with local_opencode(answer) as (port, _observed):
                    def exchange(peer):
                        sample = self.monitor(peer)
                        self.assert_host(sample)
                        self.assertFalse(sample["agents_available"])
                        self.assertFalse(sample["agents_complete"])
                        self.assertIsNone(sample["agent_total"])
                        self.assertEqual((sample["agents"], sample["volumes"]), ([], []))

                    self.run_peer(exchange, opencode_port=port)

    def test_mismatched_metadata_cannot_retarget_an_active_agent_or_probe_a_directory(self):
        def answer(target):
            if target == "/api/info":
                return 200, {"id": "fixture"}
            if target == "/api/session/active":
                return 200, {"data": {"ses_original": {"type": "running"}}}
            if target == "/api/session/ses_original":
                return 200, {"data": {"id": "ses_other", "projectID": "prj_other", "title": "Wrong source",
                                      "location": {"directory": "/"}}}
            return 404, {}

        with local_opencode(answer) as (port, _observed):
            def exchange(peer):
                sample = self.monitor(peer)
                self.assertEqual(sample["agent_total"], 1)
                self.assertFalse(sample["agents_complete"])
                self.assertEqual(sample["agents"], [{"id": "ses_original", "state": "running", "project_id": None,
                                                       "directory": None, "name": None, "parent_id": None}])
                self.assertEqual(sample["volumes"], [])
                self.assertIn("metadata_unavailable", sample["errors"])

            self.run_peer(exchange, opencode_port=port)

    def test_slow_local_api_cannot_hold_the_worker_or_trigger_mutations(self):
        def answer(_target):
            time.sleep(1.2)
            return 200, {"id": "too-late"}

        with local_opencode(answer) as (port, observed):
            def exchange(peer):
                started = time.monotonic()
                sample = self.monitor(peer)
                self.assertLess(time.monotonic() - started, 3.5)
                self.assert_host(sample)
                self.assertIn("opencode_unavailable", sample["errors"])
                peer.sendall(wire.encoded(b'{"type":"ping"}'))
                _kind, response = wire.receive(peer)
                self.assertEqual(json.loads(response), {"type": "heartbeat"})

            self.run_peer(exchange, opencode_port=port)
            self.assertEqual([path for path, _auth in observed], ["/api/info"])

    def test_monitor_envelope_cannot_supply_paths_options_or_bad_schema(self):
        for extra in ({"directory": "/private"}, {"schema": True}, {"id": "../../private"}):
            with self.subTest(extra=extra):
                def answer(_target):
                    self.fail("An invalid monitor command must not reach local OpenCode")

                with local_opencode(answer) as (port, observed):
                    def exchange(peer):
                        command = {"type": "monitor", "id": "monitor_1", "schema": 1, **extra}
                        peer.sendall(wire.encoded(json.dumps(command).encode()))
                        self.assertEqual(peer.recv(1), b"")

                    self.run_peer(exchange, opencode_port=port)
                    self.assertEqual(observed, [])


if __name__ == "__main__":
    unittest.main()
