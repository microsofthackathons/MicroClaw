import asyncio
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from harbor.models.task.task import Task
from microclaw_harbor.environment import WindowsDesktop

ROOT = Path(__file__).resolve().parents[1]


class ContractTests(unittest.TestCase):
    def test_environment_folder_routes_to_its_reviewed_parent_task(self):
        adapter = object.__new__(WindowsDesktop)
        for name in (
            "goals-chat-lifecycle",
            "goals-agent-isolation",
            "local-model-ui-lifecycle",
            "qwen-model-ui-lifecycle",
            "minimax-model-ui-lifecycle",
            "web-search-parallel-ui-lifecycle",
            "web-search-brave-ui-lifecycle",
            "web-search-tavily-ui-lifecycle",
            "settings-ui-smoke",
        ):
            adapter.environment_dir = ROOT / "tasks" / name / "environment"
            self.assertEqual(adapter._task_name(), name)
        adapter.environment_dir = ROOT / "tasks" / "unreviewed" / "environment"
        with self.assertRaises(ValueError):
            adapter._task_name()

    def test_task_uses_harbor_schema_and_windows_scripts(self):
        for name in (
            "goals-chat-lifecycle",
            "goals-agent-isolation",
            "local-model-ui-lifecycle",
            "qwen-model-ui-lifecycle",
            "minimax-model-ui-lifecycle",
            "web-search-parallel-ui-lifecycle",
            "web-search-brave-ui-lifecycle",
            "web-search-tavily-ui-lifecycle",
            "settings-ui-smoke",
        ):
            with self.subTest(task=name):
                task = Task(ROOT / "tasks" / name)
                self.assertEqual(task.config.environment.os.value, "windows")
                self.assertTrue(task.paths.solve_path_for(task.config.environment.os).is_file())
                self.assertTrue(task.paths.test_path_for(task.config.environment.os).is_file())

    def test_virtual_paths_cannot_address_the_host_or_escape_the_trial(self):
        with tempfile.TemporaryDirectory() as root:
            adapter = object.__new__(WindowsDesktop)
            adapter.root = Path(root).resolve()
            self.assertEqual(
                adapter.local_path(r"C:\logs\verifier\reward.txt"),
                adapter.root / "logs/verifier/reward.txt",
            )
            for value in (
                r"C:\Users\someone",
                r"C:\logs\..\..\outside",
                r"D:\logs",
                "relative",
                "C:\\",
            ):
                with self.assertRaises(ValueError):
                    adapter.local_path(value)

    def test_failed_desktop_cleanup_retains_the_private_profile(self):
        work = ROOT / ".work"
        work.mkdir(exist_ok=True)
        root = Path(tempfile.mkdtemp(prefix="trial-test-", dir=work)).resolve()
        try:
            (root / "workdir/profile").mkdir(parents=True)
            (root / "logs/agent").mkdir(parents=True)
            (root / "logs/agent/evidence.json").write_text(
                json.dumps({"checkpoints": [{"name": "cleanup", "ok": False}]}), encoding="utf-8"
            )
            adapter = object.__new__(WindowsDesktop)
            adapter.root, adapter.process = root, None
            with self.assertRaises(RuntimeError):
                asyncio.run(adapter.stop())
            self.assertTrue(root.exists())
        finally:
            if root.parent != work.resolve():
                raise ValueError("Invalid test cleanup path")
            shutil.rmtree(root)

    def test_failed_verifier_retains_artifacts_after_graceful_cleanup(self):
        work = ROOT / ".work"
        work.mkdir(exist_ok=True)
        root = Path(tempfile.mkdtemp(prefix="trial-test-", dir=work)).resolve()
        try:
            (root / "workdir/profile").mkdir(parents=True)
            (root / "logs/agent").mkdir(parents=True)
            (root / "logs/verifier").mkdir(parents=True)
            (root / "logs/agent/evidence.json").write_text(
                json.dumps(
                    {
                        "status": "COMPLETE",
                        "checkpoints": [{"name": "cleanup", "ok": True, "forced": False}],
                    }
                ),
                encoding="utf-8",
            )
            (root / "logs/verifier/result.json").write_text(
                json.dumps({"status": "FAIL"}), encoding="utf-8"
            )
            adapter = object.__new__(WindowsDesktop)
            adapter.root, adapter.process = root, None
            asyncio.run(adapter.stop())
            self.assertTrue(root.exists())
            (root / "logs/verifier/result.json").write_text(
                json.dumps({"status": "PASS"}), encoding="utf-8"
            )
            deep = root / "workdir" / ("nested-" * 12) / ("package-" * 12)
            native_deep = Path("\\\\?\\" + str(deep)) if os.name == "nt" else deep
            native_deep.mkdir(parents=True)
            (native_deep / "fixture.txt").write_text("synthetic", encoding="utf-8")
            asyncio.run(adapter.stop())
            self.assertFalse(root.exists())
        finally:
            if root.parent != work.resolve():
                raise ValueError("Invalid test cleanup path")
            if root.exists():
                shutil.rmtree(root)


if __name__ == "__main__":
    unittest.main()
