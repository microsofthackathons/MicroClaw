"""Runs reviewed desktop tasks in disposable profiles on the interactive Windows host.

This is deliberately not a security sandbox or an arbitrary-command environment.
Only Harbor's oracle/verifier batch entry points and reward cleanup are accepted.
Virtual C:\\ paths never address the host drive root.
"""

import asyncio
import json
import os
import re
import shutil
import tempfile
from pathlib import Path, PureWindowsPath

from harbor.environments.base import BaseEnvironment, ExecResult
from harbor.environments.capabilities import EnvironmentCapabilities

ROOT = Path(__file__).resolve().parents[1]


class WindowsDesktop(BaseEnvironment):
    def __init__(self, *args, config_path=None, **kwargs):
        self.config_path = (
            str(Path(config_path).resolve())
            if config_path
            else str(
                Path(os.environ.get("LOCALAPPDATA", Path.home())) / "MicroClawBench" / "goals.json"
            )
        )
        self.root = None
        self.process = None
        super().__init__(*args, **kwargs)

    @staticmethod
    def type():
        return "microclaw-windows-desktop"

    @property
    def capabilities(self):
        return EnvironmentCapabilities(windows=True)

    def _validate_definition(self):
        self._task_name()

    def _task_name(self):
        definition = self.environment_dir.resolve()
        if (
            definition.parent.parent != ROOT / "tasks"
            or definition.name != "environment"
            or definition.parent.name
            not in {
                "goals-chat-lifecycle",
                "goals-agent-isolation",
                "local-model-ui-lifecycle",
                "qwen-model-ui-lifecycle",
                "minimax-model-ui-lifecycle",
                "web-search-parallel-ui-lifecycle",
                "web-search-brave-ui-lifecycle",
                "web-search-tavily-ui-lifecycle",
                "settings-ui-smoke",
            }
            or not (definition / "desktop.json").is_file()
        ):
            raise ValueError("Only reviewed MicroClaw desktop task definitions are supported")
        return definition.parent.name

    def local_path(self, value):
        virtual = PureWindowsPath(str(value))
        if virtual.drive.lower() != "c:" or not virtual.is_absolute() or ".." in virtual.parts:
            raise ValueError("Expected an absolute Harbor virtual C: path")
        relative = virtual.parts[1:]
        if not relative or relative[0].lower() not in {"logs", "tests", "solution", "workdir"}:
            raise ValueError("Unsupported Harbor virtual directory")
        target = self.root.joinpath(*relative).resolve()
        if not target.is_relative_to(self.root) or target == self.root:
            raise ValueError("Path escapes this trial")
        return target

    async def start(self, force_build=False):
        if os.name != "nt":
            raise RuntimeError("An interactive Windows desktop is required")
        work = ROOT / ".work"
        work.mkdir(exist_ok=True)
        self.root = Path(tempfile.mkdtemp(prefix="trial-", dir=work)).resolve()
        for name in (
            "logs/agent",
            "logs/verifier",
            "logs/artifacts",
            "tests",
            "solution",
            "workdir",
        ):
            (self.root / name).mkdir(parents=True, exist_ok=True)

    async def _stop_process(self):
        if self.process and self.process.returncode is None:
            # Only the process created by this trial, including its owned desktop/Gateway.
            killer = await asyncio.create_subprocess_exec(
                "taskkill.exe",
                "/PID",
                str(self.process.pid),
                "/T",
                "/F",
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await killer.wait()
            await self.process.wait()

    async def stop(self, delete=True):
        await self._stop_process()
        if delete and self.root:
            target = self.root.resolve()
            if target.parent != (ROOT / ".work").resolve() or not target.name.startswith("trial-"):
                raise ValueError("Invalid trial cleanup path")
            if (target / "workdir" / "profile").exists():
                try:
                    evidence = json.loads(
                        (target / "logs/agent/evidence.json").read_text(encoding="utf-8")
                    )
                    cleaned = any(
                        p.get("name") == "cleanup" and p.get("ok") is True
                        for p in evidence.get("checkpoints", [])
                    )
                except (OSError, ValueError):
                    cleaned = False
                if not cleaned:
                    raise RuntimeError(
                        f"Desktop cleanup was not confirmed; private profile retained at {target}"
                    )
                try:
                    verdict = json.loads(
                        (target / "logs/verifier/result.json").read_text(encoding="utf-8")
                    )
                except (OSError, ValueError):
                    verdict = {}
                if evidence.get("status") != "COMPLETE" or verdict.get("status") != "PASS":
                    # Preserve failed trial artifacts privately without preventing the next serial run.
                    return
            shutil.rmtree("\\\\?\\" + str(target) if os.name == "nt" else target)

    async def upload_file(self, source_path, target_path):
        target = self.local_path(target_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source_path, target)

    async def upload_dir(self, source_dir, target_dir):
        shutil.copytree(source_dir, self.local_path(target_dir), dirs_exist_ok=True)

    async def download_file(self, source_path, target_path):
        Path(target_path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(self.local_path(source_path), target_path)

    async def download_dir(self, source_dir, target_dir):
        shutil.copytree(self.local_path(source_dir), target_dir, dirs_exist_ok=True)

    async def is_dir(self, path, user=None):
        return self.local_path(path).is_dir()

    async def is_file(self, path, user=None):
        return self.local_path(path).is_file()

    async def reset_dirs(self, *, remove_dirs, create_dirs, chmod_dirs=None):
        for directory in remove_dirs:
            target = self.local_path(directory)
            if target.exists():
                shutil.rmtree(target)
        return await self.ensure_dirs(create_dirs)

    async def ensure_dirs(self, dirs, *, chmod=True):
        for directory in dirs:
            self.local_path(directory).mkdir(parents=True, exist_ok=True)
        return ExecResult(return_code=0)

    async def empty_dirs(self, dirs, *, chmod=True):
        return await self.reset_dirs(remove_dirs=dirs, create_dirs=dirs)

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        if user is not None:
            raise ValueError("User switching is unsupported")
        # Harbor removes old reward files before invoking the verifier. Do it natively.
        if "del /F /Q" in command and "reward.txt" in command and "reward.json" in command:
            for name in ("reward.txt", "reward.json"):
                (self.root / "logs" / "verifier" / name).unlink(missing_ok=True)
            return ExecResult(return_code=0)
        matches = re.findall(r"C:[\\/](?:solution[\\/]solve|tests[\\/]test)\.bat", command, re.I)
        if len(matches) != 1:
            raise ValueError("This adapter only runs the task's solve.bat and test.bat")
        script = self.local_path(matches[0])
        process_env = dict(os.environ)
        process_env.update(self._merge_env(env) or {})
        process_env.update(
            {
                "MICROCLAW_BENCH_ROOT": str(ROOT),
                "MICROCLAW_BENCH_WORK": str(self.root / "workdir"),
                "MICROCLAW_BENCH_CONFIG": self.config_path,
                "MICROCLAW_BENCH_TASK": self._task_name(),
                "MICROCLAW_BENCH_EVIDENCE": str(self.root / "logs" / "agent" / "evidence.json"),
                "MICROCLAW_BENCH_REPORT_DIR": str(self.trial_paths.agent_dir.resolve()),
                "MICROCLAW_BENCH_REWARD": str(self.root / "logs" / "verifier"),
            }
        )
        self.process = await asyncio.create_subprocess_exec(
            "cmd.exe",
            "/d",
            "/c",
            str(script),
            cwd=self.local_path(cwd) if cwd else self.root / "workdir",
            env=process_env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(self.process.communicate(), timeout_sec)
        except (TimeoutError, asyncio.CancelledError):
            await self._stop_process()
            raise
        # Scripts emit only machine statuses. Never copy application stdout or secrets here.
        output = stdout.decode("utf-8", errors="replace")
        errors = stderr.decode("utf-8", errors="replace")
        log_matches = re.findall(r"C:[\\/]logs[\\/](?:agent|verifier)[\\/][\w.-]+", command, re.I)
        if log_matches:
            self.local_path(log_matches[0]).write_text(output + errors, encoding="utf-8")
        return ExecResult(stdout=output, stderr=errors, return_code=self.process.returncode)
