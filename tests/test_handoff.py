#!/usr/bin/env python3
"""Unit tests for scripts/handoff.py (Agent A API mocked; no network, no real keys)."""
import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("handoff", ROOT / "scripts" / "handoff.py")
handoff = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(handoff)

FAKE_KEY = "fake-user-key-DO-NOT-LEAK-123"
FAKE_SYSTEM = "You are Example Builder.\n- Be concise.\n- Verify changes."


class FakeAPI:
    def __init__(self):
        self.calls = []
        self.system_message = FAKE_SYSTEM

    def __call__(self, method, base_url, path, key, payload=None, timeout=90):
        self.calls.append({"method": method, "base_url": base_url, "path": path,
                           "payload": payload, "key": key})
        if path.startswith("/v1/agents/config"):
            return 200, json.dumps({
                "object": "agent.config",
                "slug": "example-builder",
                "name": "example-builder",
                "description": "Example handoff agent",
                "system_message": self.system_message,
                "model": "deepseek-v4.1-flash",
                "provider": "opencode",
                "temp": 0.4,
                "trained": False,
                "rag": "",
                "needs_memory": True,
                "enable_rerank": True,
                "enable_thinking": True,
            })
        if path == "/admin/personality/fork":
            return 200, json.dumps({"ok": True, "namespace": "example-builder", "model": "deepseek-v4.1-flash"})
        if path == "/admin/personality/refresh":
            return 200, json.dumps({"count": 1})
        if path == "/v1/chat/completions":
            return 200, json.dumps({"choices": [{"message": {"content": "OK"}, "finish_reason": "stop"}]})
        raise AssertionError(f"unexpected API call: {method} {path}")


class HandoffTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.env = mock.patch.dict(os.environ, {"AGENTA_API_KEY": FAKE_KEY}, clear=False)
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def test_strip_jsonc(self):
        text = '{\n // comment\n "a": "http://x", /* block */ "b": [1, 2,],\n}\n'
        self.assertEqual(json.loads(handoff.strip_jsonc(text)), {"a": "http://x", "b": [1, 2]})

    def test_export_creates_handoff_without_secrets(self):
        api = FakeAPI()
        with mock.patch.object(handoff, "api_request", api):
            out = handoff.export_agent("example-builder", self.dir, opencode=True)

        agents = (self.dir / "AGENTS.md").read_text()
        self.assertIn(handoff.BEGIN_MARKER, agents)
        self.assertIn("You are Example Builder.", agents)
        self.assertEqual(agents.count(handoff.BEGIN_MARKER), 1)

        manifest_text = (self.dir / ".agent-handoff.json").read_text()
        manifest = json.loads(manifest_text)
        self.assertEqual(manifest["agent"]["slug"], "example-builder")
        self.assertEqual(manifest["agent"]["provider"], "opencode")
        self.assertEqual(manifest["direct"]["ref"], "opencode-go/deepseek-v4.1-flash")
        self.assertEqual(manifest["fallback"]["ref"], "agent-a/example-builder")

        cfg = json.loads((self.dir / "opencode.json").read_text())
        self.assertEqual(cfg["model"], "opencode-go/deepseek-v4.1-flash")
        self.assertEqual(cfg["providers"]["opencode-go"]["settings"]["apiKey"], "{env:OPENCODE_API_KEY}")
        self.assertEqual(cfg["providers"]["agent-a"]["settings"]["apiKey"], "{env:AGENTA_API_KEY}")
        self.assertIn("example-builder", cfg["providers"]["agent-a"]["models"])

        for text in (agents, manifest_text, (self.dir / "opencode.json").read_text()):
            self.assertNotIn(FAKE_KEY, text)
        self.assertEqual(out["system_message_sha256"], handoff.sha256_text(FAKE_SYSTEM))

    def test_export_preserves_existing_agents_md_and_replaces_block(self):
        (self.dir / "AGENTS.md").write_text("# Project rules\n\nKeep me.\n")
        api = FakeAPI()
        with mock.patch.object(handoff, "api_request", api):
            handoff.export_agent("example-builder", self.dir)
        text1 = (self.dir / "AGENTS.md").read_text()
        self.assertIn("# Project rules", text1)
        self.assertIn("Keep me.", text1)
        self.assertIn("Be concise.", text1)
        self.assertEqual(text1.count(handoff.BEGIN_MARKER), 1)
        self.assertTrue(any((self.dir / ".agent-handoff/backups").iterdir()))

        api.system_message = "Updated prompt only."
        with mock.patch.object(handoff, "api_request", api):
            handoff.export_agent("example-builder", self.dir)
        text2 = (self.dir / "AGENTS.md").read_text()
        self.assertIn("# Project rules", text2)
        self.assertIn("Updated prompt only.", text2)
        self.assertNotIn("Be concise.", text2)
        self.assertEqual(text2.count(handoff.BEGIN_MARKER), 1)

    def test_push_updates_cloud_in_place_and_refreshes(self):
        api = FakeAPI()
        with mock.patch.object(handoff, "api_request", api):
            handoff.export_agent("example-builder", self.dir)
        path = self.dir / "AGENTS.md"
        path.write_text(path.read_text().replace("Be concise.", "Be extremely concise."))

        api.calls.clear()
        with mock.patch.object(handoff, "api_request", api):
            out = handoff.push_agent(self.dir)

        fork_calls = [c for c in api.calls if c["path"] == "/admin/personality/fork"]
        self.assertEqual(len(fork_calls), 1)
        payload = fork_calls[0]["payload"]
        self.assertEqual(payload["source"], "example-builder")
        self.assertEqual(payload["target"], "example-builder")
        self.assertIn("Be extremely concise.", payload["system_message"])
        self.assertTrue(any(c["path"] == "/admin/personality/refresh" for c in api.calls))
        self.assertTrue(out.get("test_ok"))
        self.assertEqual(out["test_content"], "OK")
        manifest = json.loads((self.dir / ".agent-handoff.json").read_text())
        self.assertIn("pushed_at", manifest["cloud"])
        self.assertEqual(manifest["cloud"]["system_message_sha256"],
                         handoff.sha256_text(payload["system_message"]))

    def test_push_dry_run_sends_no_mutations(self):
        api = FakeAPI()
        with mock.patch.object(handoff, "api_request", api):
            handoff.export_agent("example-builder", self.dir)
        path = self.dir / "AGENTS.md"
        path.write_text(path.read_text().replace("Be concise.", "Changed."))
        api.calls.clear()
        with mock.patch.object(handoff, "api_request", api):
            out = handoff.push_agent(self.dir, dry_run=True)
        self.assertTrue(out["dry_run"])
        self.assertEqual([c["path"] for c in api.calls], ["/v1/agents/config?slug=example-builder"])

    def test_status_compares_local_and_cloud(self):
        api = FakeAPI()
        with mock.patch.object(handoff, "api_request", api):
            handoff.export_agent("example-builder", self.dir)
            st = handoff.status_agent(self.dir)
        self.assertTrue(st["in_sync"])
        path = self.dir / "AGENTS.md"
        path.write_text(path.read_text().replace("Be concise.", "Local edit."))
        with mock.patch.object(handoff, "api_request", api):
            st2 = handoff.status_agent(self.dir)
        self.assertFalse(st2["in_sync"])

    def test_cli_output_never_prints_key(self):
        api = FakeAPI()
        buf = io.StringIO()
        with mock.patch.object(handoff, "api_request", api), contextlib.redirect_stdout(buf):
            rc = handoff.main(["export", "example-builder", "--dir", str(self.dir), "--opencode"])
        self.assertEqual(rc, 0)
        self.assertNotIn(FAKE_KEY, buf.getvalue())


if __name__ == "__main__":
    unittest.main()
