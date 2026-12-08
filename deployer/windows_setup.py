"""Windows-native Node.js + OpenClaw installation.

Downloads Node.js from a selected binary mirror and installs OpenClaw
using MicroClaw's application-specific npm source configuration.
"""

import hashlib
import json
import ntpath
import os
import platform
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from deployer.bundled_upgrade import TERMINAL_PHASES, BundledUpgrade, plain_path
from deployer.install_manifest import (
    build_identity_matches,
    committed_install_manifest,
    load_install_manifest,
    resolve_bundled_install_manifest,
    write_install_manifest,
)
from deployer.install_timing import RuntimePreparationTiming, run_timed_process
from deployer.lightweight_backup import BACKUP_SCOPE, create_lightweight_archive
from deployer.logger import DeployerLogger
from deployer.npm_registry import (
    REGISTRY_CONFIG_NAME,
    load_registry_config,
    normalize_npm_registry,
    registry_environment,
    resolve_npm_registry,
)
from deployer.openclaw_package_upgrade import PackageManagerUpgrade, package_upgrade_lock
from deployer.openclaw_upgrade import (
    RECOVERABLE_PHASES,
    OpenClawInstallation,
    OpenClawUpgradeTransaction,
    UpgradeBackupMode,
    UpgradeInProgressError,
    UpgradePhase,
    _atomic_json_write,
    managed_state_paths,
    process_is_alive,
    process_started_at,
    prune_previous_committed_backups,
)
from deployer.openclaw_version import (
    NODE_DEFAULT_MAJOR,
    NODE_ENGINE_RANGE,
    NODE_FALLBACK_VERSION,
    OPENCLAW_TARGET_VERSION,
    is_supported_node_version,
)
from deployer.skill_catalog import export_catalog_json, export_managed_catalog_json
from deployer.uninstaller_bundle import (
    UninstallerBundleError,
    bundles_match,
    publish_uninstaller_bundle,
    resolve_uninstaller_bundle,
    validate_uninstaller_bundle,
)

# ── Mirror URLs ──
# Mirror names — used as keys into MIRRORS and as the fallback when probing fails.
MIRROR_OFFICIAL = "official"
MIRROR_NPMMIRROR = "npmmirror"
MIRROR_TENCENT = "tencent"
MIRROR_HUAWEI = "huawei"
MIRROR_FALLBACK = MIRROR_NPMMIRROR
NPM_REGISTRY_HUAWEI = "https://repo.huaweicloud.com/repository/npm/"
NPM_REGISTRY_HUAWEI_MIRRORS = "https://mirrors.huaweicloud.com/repository/npm/"
_PARALLEL_PLUGIN_ID = "parallel"
_PARALLEL_PLUGIN_PACKAGE = "@openclaw/parallel-plugin"
_PARALLEL_PLUGIN_SPEC = f"{_PARALLEL_PLUGIN_PACKAGE}@{OPENCLAW_TARGET_VERSION}"
_RETRYABLE_NPM_REGISTRY_ERROR = re.compile(
    r"ERR_SSL|TLS|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ETARGET|"
    r"\bE(?:401|403|404|408|429|5\d{2})\b|"
    r"\b(?:401|403|404|408|429|5\d{2})\b",
    re.IGNORECASE,
)
_LOCAL_MODEL_PLUGIN_ID = "llama-cpp"
_LOCAL_MODEL_PLUGIN_PACKAGE = "@openclaw/llama-cpp-provider"
_LOCAL_MODEL_PLUGIN_VERSION = "2026.10.5"
_LOCAL_MODEL_PLUGIN_SHA256 = "8c782ef30d528be1a7b57f80d9cfd30b18d52087452f98168894d2da387519e9"
_PARALLEL_FREE_PROVIDER = "parallel-free"
_SEARCH_PROVIDERS_REQUIRING_KEY = {"brave", "tavily"}
_SEARCH_PLUGINS = {
    _PARALLEL_FREE_PROVIDER: (_PARALLEL_PLUGIN_ID, _PARALLEL_PLUGIN_PACKAGE),
    "brave": ("brave", "@openclaw/brave-plugin"),
    "tavily": ("tavily", "@openclaw/tavily-plugin"),
}
_VALIDATION_MANAGED_EXTENSION_IDS = frozenset(
    {
        "openclaw-weixin",
        _LOCAL_MODEL_PLUGIN_ID,
        *(plugin_id for plugin_id, _ in _SEARCH_PLUGINS.values()),
    }
)
_TODO_PLUGIN_ID = "microclaw-todos"
_TODO_PLUGIN_PACKAGE = "@microclaw/todos"
_TODO_PLUGIN_ASSETS = ("package.json", "openclaw.plugin.json", "index.mjs", "store.mjs")
_TODO_PLUGIN_MAX_FILE_BYTES = 1024 * 1024
_TODO_PLUGIN_DIR_RE = re.compile(r"^microclaw-todos-[a-f0-9]{64}$")
_QWEN_PLUGIN_ID = "qwen"
_QWEN_RESOURCE_DIR_NAME = "openclaw-qwen"
_QWEN_PLUGIN_PACKAGE = "@openclaw/qwen-provider"
_QWEN_PLUGIN_MANIFEST = "microclaw-runtime.json"
_QWEN_PLUGIN_CONTRACT = "microclaw.qwen-runtime.v1"
_QWEN_PLUGIN_DIR_RE = re.compile(r"^openclaw-qwen-[a-f0-9]{64}$")
_INSTALLER_BUNDLED_PLUGINS_ARGUMENT = "--prepare-installer-bundled-plugins"
_INSTALLER_BUNDLED_PLUGINS_RECEIPT = "MICROCLAW_INSTALLER_BUNDLED_PLUGINS "

MIRRORS = {
    MIRROR_OFFICIAL: {
        "node_download_base": "https://nodejs.org/dist",
        "git_mirror_base": "https://github.com/git-for-windows/git/releases/download",
        "npm_registry": "https://registry.npmjs.org",
    },
    MIRROR_NPMMIRROR: {
        "node_download_base": "https://registry.npmmirror.com/-/binary/node",
        "git_mirror_base": "https://registry.npmmirror.com/-/binary/git-for-windows",
        "npm_registry": "https://registry.npmmirror.com",
    },
    MIRROR_TENCENT: {
        "node_download_base": "https://mirrors.cloud.tencent.com/nodejs-release",
        "git_mirror_base": "https://registry.npmmirror.com/-/binary/git-for-windows",  # tencent has no Git mirror
        "npm_registry": "http://mirrors.cloud.tencent.com/npm/",
    },
    MIRROR_HUAWEI: {
        # Huawei Cloud mirrors nodejs.org/dist verbatim and stays reachable on
        # locked-down corporate networks that block the *.npmmirror.com CDN.
        "node_download_base": "https://repo.huaweicloud.com/nodejs",
        "git_mirror_base": "https://github.com/git-for-windows/git/releases/download",
        "npm_registry": NPM_REGISTRY_HUAWEI,
    },
}

# Order in which Node.js binary mirrors are tried when the selected one is
# unreachable. official + Huawei tend to work on corporate networks that block
# the npmmirror CDN, so they lead the fallback chain.
NODE_MIRROR_FALLBACK_ORDER = (
    MIRROR_OFFICIAL,
    MIRROR_HUAWEI,
    MIRROR_TENCENT,
    MIRROR_NPMMIRROR,
)

# Order in which Git-for-Windows mirrors are tried when the selected one is
# unreachable. The official GitHub releases host works on corp networks that
# block the npmmirror CDN, so it leads the fallback chain. (official + huawei
# share the GitHub base and collapse to one entry after de-duplication.)
GIT_MIRROR_FALLBACK_ORDER = (
    MIRROR_OFFICIAL,
    MIRROR_HUAWEI,
    MIRROR_NPMMIRROR,
    MIRROR_TENCENT,
)

# Default install location.
#
# The Node.js Windows MSI is authored as a per-machine installer (it does
# NOT support per-user installs — passing ``MSIINSTALLPERUSER=1`` fails with
# exit code 1603).  Its default ``INSTALLDIR`` is ``C:\Program Files\nodejs``
# and we mirror that here so the standard, Authenticode-trusted path is
# used.  Windows Defender does not flag binaries under Program Files the
# way it did with the previous zip-extract-to-dotfolder approach.
#
# Legacy zip-extract layouts under ~/.openclaw-node and the per-user
# ``%LocalAppData%\Programs\nodejs`` directory are still recognised at
# runtime for users upgrading from earlier builds (see check_node_windows /
# sandbox-state.js).
_PROGRAM_FILES = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
_LOCAL_APPDATA = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local")))
DEFAULT_NODE_DIR = Path(
    os.environ.get(
        "OPENCLAW_NODE_DIR",
        str(_PROGRAM_FILES / "nodejs"),
    )
)
LEGACY_NODE_DIRS = (
    Path.home() / ".openclaw-node",
    _LOCAL_APPDATA / "Programs" / "nodejs",
)
# Standard, Authenticode-trusted locations the system Node.js MSI installs
# to.  We accept a system Node at any of these paths without forcing a
# reinstall, as long as the version satisfies our minimum.
_STANDARD_NODE_DIRS = (
    _PROGRAM_FILES / "nodejs",
    _LOCAL_APPDATA / "Programs" / "nodejs",
)

DEFAULT_DESKTOP_DIR = Path(
    os.environ.get(
        "MICROCLAW_DIR",
        str(Path.home() / ".microclaw"),
    )
)

# Strict pattern for version strings interpolated into URLs/commands
_VERSION_RE = re.compile(r"^\d+(\.\d+){0,2}$")

# Hide console windows spawned by subprocess on Windows
_CREATE_NO_WINDOW = 0x08000000
_CREATE_SUSPENDED = 0x00000004

# Per-call timeout (seconds) for `openclaw gateway call ...` RPC probes run
# during post-install validation. Each probe cold-starts the OpenClaw CLI, and
# on freshly-provisioned machines (empty V8 compile cache + antivirus scanning
# newly-written files) that start alone can take 30-60s, so this must be well
# above the CLI boot time to avoid spurious validation failures.
_OPENCLAW_RPC_TIMEOUT = 120
_DESKTOP_RUNTIME_PREPARATION_TIMEOUT = 600
_DESKTOP_RUNTIME_RECEIPT = "MICROCLAW_INSTALLER_RUNTIME "


class _WindowsKillOnCloseJob:
    """Own a Windows Job Object that terminates its process tree when closed."""

    def __init__(self, handle: object | None):
        self._handle = handle

    @classmethod
    def attach(cls, process: subprocess.Popen) -> "_WindowsKillOnCloseJob":
        if os.name != "nt":
            return cls(None)

        import ctypes
        from ctypes import wintypes

        class _IoCounters(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_uint64),
                ("WriteOperationCount", ctypes.c_uint64),
                ("OtherOperationCount", ctypes.c_uint64),
                ("ReadTransferCount", ctypes.c_uint64),
                ("WriteTransferCount", ctypes.c_uint64),
                ("OtherTransferCount", ctypes.c_uint64),
            ]

        class _BasicLimitInformation(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class _ExtendedLimitInformation(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", _BasicLimitInformation),
                ("IoInfo", _IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.SetInformationJobObject.argtypes = [
            wintypes.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            wintypes.DWORD,
        ]
        kernel32.SetInformationJobObject.restype = wintypes.BOOL
        kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        handle = kernel32.CreateJobObjectW(None, None)
        if not handle:
            error = ctypes.get_last_error()
            raise OSError(error, ctypes.FormatError(error))

        information = _ExtendedLimitInformation()
        information.BasicLimitInformation.LimitFlags = 0x00002000
        if not kernel32.SetInformationJobObject(
            handle,
            9,
            ctypes.byref(information),
            ctypes.sizeof(information),
        ) or not kernel32.AssignProcessToJobObject(handle, wintypes.HANDLE(int(process._handle))):
            error = ctypes.get_last_error()
            kernel32.CloseHandle(handle)
            raise OSError(error, ctypes.FormatError(error))
        return cls(handle)

    def close(self) -> None:
        handle = self._handle
        if handle is None:
            return
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        kernel32.CloseHandle(handle)
        self._handle = None

    @staticmethod
    def resume(process: subprocess.Popen) -> None:
        if os.name != "nt":
            return

        import ctypes
        from ctypes import wintypes

        class _ThreadEntry32(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD),
                ("cntUsage", wintypes.DWORD),
                ("th32ThreadID", wintypes.DWORD),
                ("th32OwnerProcessID", wintypes.DWORD),
                ("tpBasePri", wintypes.LONG),
                ("tpDeltaPri", wintypes.LONG),
                ("dwFlags", wintypes.DWORD),
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        kernel32.Thread32First.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(_ThreadEntry32),
        ]
        kernel32.Thread32First.restype = wintypes.BOOL
        kernel32.Thread32Next.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(_ThreadEntry32),
        ]
        kernel32.Thread32Next.restype = wintypes.BOOL
        kernel32.OpenThread.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenThread.restype = wintypes.HANDLE
        kernel32.ResumeThread.argtypes = [wintypes.HANDLE]
        kernel32.ResumeThread.restype = wintypes.DWORD
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        snapshot = kernel32.CreateToolhelp32Snapshot(0x00000004, 0)
        if snapshot == ctypes.c_void_p(-1).value:
            error = ctypes.get_last_error()
            raise OSError(error, ctypes.FormatError(error))

        resumed = 0
        entry = _ThreadEntry32()
        entry.dwSize = ctypes.sizeof(entry)
        try:
            has_entry = bool(kernel32.Thread32First(snapshot, ctypes.byref(entry)))
            while has_entry:
                if entry.th32OwnerProcessID == process.pid:
                    thread = kernel32.OpenThread(0x0002, False, entry.th32ThreadID)
                    if not thread:
                        error = ctypes.get_last_error()
                        raise OSError(error, ctypes.FormatError(error))
                    try:
                        if kernel32.ResumeThread(thread) == 0xFFFFFFFF:
                            error = ctypes.get_last_error()
                            raise OSError(error, ctypes.FormatError(error))
                        resumed += 1
                    finally:
                        kernel32.CloseHandle(thread)
                has_entry = bool(kernel32.Thread32Next(snapshot, ctypes.byref(entry)))
        finally:
            kernel32.CloseHandle(snapshot)
        if resumed == 0:
            raise ProcessLookupError(f"no suspended thread found for process {process.pid}")


@dataclass(frozen=True)
class OpenClawInstallAttempt:
    returncode: int
    output: str
    installed_version: str | None


@dataclass(frozen=True)
class ActiveGateway:
    pid: int | None
    port: int
    lock_path: Path | None


@dataclass(frozen=True)
class ActiveInstallation:
    pids: tuple[int, ...]
    gateway: ActiveGateway | None


@dataclass(frozen=True)
class WeixinPluginPolicy:
    plugins_enabled_present: bool
    plugins_enabled: bool | None
    entry_present: bool
    entry: dict[str, object] | None
    allow_present: bool
    allow: list[str] | None
    deny_present: bool
    deny: list[str] | None

    @property
    def expects_enabled(self) -> bool:
        if self.plugins_enabled is False:
            return False
        if self.entry is not None and self.entry.get("enabled") is False:
            return False
        if self.deny is not None and "openclaw-weixin" in self.deny:
            return False
        return not self.allow or "openclaw-weixin" in self.allow


@dataclass(frozen=True)
class _ProcessInfo:
    parent_pid: int
    name: str
    command_line: str


class NodeInstallBlocked(RuntimeError):
    """Node.js MSI failed for a deterministic reason that a retry cannot fix.

    Raised when msiexec aborts on a launch condition (e.g. a *later* version
    of Node.js is already installed, so the MSI refuses to downgrade). Retrying
    only re-triggers the UAC prompt and fails again, so the install pipeline
    treats this as fatal instead of retrying.
    """


def _search_config_object(parent: dict, key: str) -> dict:
    value = parent.get(key, {})
    if not isinstance(value, dict):
        raise ValueError(f"{key} must be an object")
    return value


def _search_plugin_disabled(plugins: dict, plugin_id: str) -> bool:
    entry = _search_config_object(_search_config_object(plugins, "entries"), plugin_id)
    deny = plugins.get("deny", [])
    if not isinstance(deny, list):
        raise ValueError("plugins.deny must be a list")
    return plugins.get("enabled") is False or entry.get("enabled") is False or plugin_id in deny


class WindowsSetup:
    """Handles Node.js + OpenClaw installation on Windows natively."""

    use_bundled_runtime = False
    _bundled_upgrade: BundledUpgrade | None = None

    def __init__(self, config, logger: DeployerLogger):
        self.cfg = config
        self.log = logger
        self.node_version = config.get("node.version", NODE_DEFAULT_MAJOR)
        # Re-read env var at construction time (UI may have set it)
        self.node_dir = Path(os.environ.get("OPENCLAW_NODE_DIR", str(DEFAULT_NODE_DIR)))
        self._node_bin: Path | None = None
        self._desktop_runtime_root: Path | None = None
        self._git_bin: str | None = None  # path to git bin directory
        self._rollback_actions: list[tuple[str, Callable]] = []
        self.use_bundled_runtime = False
        self._bundled_upgrade: BundledUpgrade | None = None
        self._openclaw_transaction: OpenClawUpgradeTransaction | None = None
        self._openclaw_upgrade_required = True
        self._weixin_policy_snapshot: WeixinPluginPolicy | None = None
        self._weixin_policy_restore_pending = False
        self._weixin_registration_verified = False
        self._install_manifest_path = (
            DEFAULT_DESKTOP_DIR / "install-state" / "install-manifest.json"
        )
        self._bundled_install_manifest = resolve_bundled_install_manifest(
            frozen=getattr(sys, "frozen", False),
            executable=Path(sys.executable),
            app_dir=Path(__file__).resolve().parent.parent,
        )
        self._persisted_install_manifest = load_install_manifest(self._install_manifest_path)
        self._uninstaller_current_for_upgrade: bool | None = None
        # Optional UI hook forwarded to upgrade transactions so long backup /
        # restore file operations can report progress instead of looking frozen.
        self.progress_callback: Callable[[str], None] | None = None

        # npm source selection is independent of Node/Git binary mirror probing.
        registry = self._desired_npm_registry()
        self._resolved_npm_registry = registry
        mirror_name = self._match_mirror_by_registry(registry)
        mirror = MIRRORS[mirror_name]
        self._node_download_base = mirror["node_download_base"]
        self._git_mirror_base = mirror["git_mirror_base"]
        self._mirror_name = mirror_name
        self._mirror_probe_pending = not (
            os.environ.get("MICROCLAW_NPM_REGISTRY")
            or config.get("npm.registry", "")
            or (DEFAULT_DESKTOP_DIR / "install-state" / REGISTRY_CONFIG_NAME).is_file()
            or (self._persisted_install_manifest or {}).get("npmRegistry")
            or (self._bundled_install_manifest or {}).get("npmRegistry")
        )

    # ────────────────────── Subprocess helper ──────────────────────

    @staticmethod
    def _run(cmd, *, timing=None, **kwargs):
        """Wrapper around subprocess.run that hides console windows on Windows."""
        kwargs.setdefault("creationflags", _CREATE_NO_WINDOW)
        if timing is not None:
            return run_timed_process(cmd, timing=timing, **kwargs)
        return subprocess.run(cmd, **kwargs)

    # ────────────────────── Mirror selection ──────────────────────

    @staticmethod
    def _match_mirror_by_registry(registry: str) -> str:
        """Map a user-provided npm registry URL back to a known mirror name.

        Falls back to ``npmmirror`` for unrecognised URLs so that Node.js
        binary downloads still go through a working CDN even when the user
        only customised the npm registry.
        """
        url = registry.lower()
        if "npmjs.org" in url:
            return MIRROR_OFFICIAL
        if "tencent" in url:
            return MIRROR_TENCENT
        if "huaweicloud.com" in url:
            return MIRROR_HUAWEI
        if "npmmirror" in url or "taobao" in url:
            return MIRROR_NPMMIRROR
        return MIRROR_FALLBACK

    def _probe_fastest_mirror(self, timeout: float = 2.5) -> str:
        """Pick the lowest-latency npm registry from MIRRORS.

        Probes every candidate's ``/-/ping`` endpoint in parallel and
        returns the mirror name (key of ``MIRRORS``) with the smallest
        round-trip time. Failures (timeout, DNS, HTTP error) score as
        infinity so they lose to any successful probe.

        The probe is bounded by ``timeout`` per mirror; total wall time is
        roughly ``timeout`` because all candidates run concurrently.
        """
        import concurrent.futures as _cf

        self.log.step("Selecting fastest download mirror…")

        def _measure(name: str, base: str) -> tuple[str, float]:
            # /-/ping is supported by registry.npmjs.org and npmmirror;
            # tencent/cnpmcore returns 404 on it but still resolves the
            # TCP+TLS handshake, which is what we actually want to time.
            url = base.rstrip("/") + "/-/ping"
            req = urllib.request.Request(url, headers={"User-Agent": "OpenClawDeployer/1.0"})
            start = time.monotonic()
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    resp.read(64)
                return name, time.monotonic() - start
            except urllib.error.HTTPError:
                # 404 / 403 still means the host is reachable.
                return name, time.monotonic() - start
            except Exception:
                return name, float("inf")

        candidates = [(name, m["npm_registry"]) for name, m in MIRRORS.items()]
        results: list[tuple[str, float]] = []
        try:
            with _cf.ThreadPoolExecutor(max_workers=len(candidates)) as pool:
                futures = [pool.submit(_measure, n, b) for n, b in candidates]
                for f in _cf.as_completed(futures, timeout=timeout + 1.0):
                    results.append(f.result())
        except Exception as e:
            self.log.debug(f"Mirror probe failed: {e}")

        if not results:
            self.log.warn(f"Mirror probe produced no results; using {MIRROR_FALLBACK}")
            return MIRROR_FALLBACK

        results.sort(key=lambda x: x[1])
        for name, latency in results:
            human = "timeout" if latency == float("inf") else f"{int(latency * 1000)} ms"
            self.log.debug(f"  mirror {name}: {human}")

        best_name, best_latency = results[0]
        if best_latency == float("inf"):
            self.log.warn(f"All mirrors unreachable; falling back to {MIRROR_FALLBACK}")
            return MIRROR_FALLBACK

        self.log.info(f"Fastest mirror: {best_name} ({int(best_latency * 1000)} ms)")
        return best_name

    def _select_download_mirror(self) -> None:
        if not self._mirror_probe_pending:
            return
        mirror_name = self._probe_fastest_mirror()
        mirror = MIRRORS[mirror_name]
        self._mirror_name = mirror_name
        self._node_download_base = mirror["node_download_base"]
        self._git_mirror_base = mirror["git_mirror_base"]
        self._mirror_probe_pending = False

    # ────────────────────── Rollback ──────────────────────

    def _register_rollback(self, label: str, fn):
        """Push a cleanup action onto the rollback stack."""
        self._rollback_actions.append((label, fn))

    def _build_install_identity_matches(self) -> bool:
        return build_identity_matches(
            getattr(self, "_bundled_install_manifest", None),
            getattr(self, "_persisted_install_manifest", None),
        )

    def _invalidate_committed_install_manifest(self) -> None:
        path = getattr(self, "_install_manifest_path", None)
        if path is not None:
            path.unlink(missing_ok=True)

    def _desired_npm_registry(self) -> str:
        configured = self.cfg.get("npm.registry", "") or getattr(self, "_resolved_npm_registry", "")
        if os.environ.get("MICROCLAW_NPM_REGISTRY") or configured:
            return resolve_npm_registry(configured=configured)
        source_file = DEFAULT_DESKTOP_DIR / "install-state" / REGISTRY_CONFIG_NAME
        return resolve_npm_registry(
            dedicated=load_registry_config(source_file),
            installed=getattr(self, "_persisted_install_manifest", None),
            bundled=getattr(self, "_bundled_install_manifest", None),
        )

    def _npm_registry_env(self, registry: str, env: dict[str, str] | None = None) -> dict[str, str]:
        base_env = self._get_env() if env is None else env
        return registry_environment(base_env, registry)

    def _desktop_install_is_current(self) -> bool:
        return self._build_install_identity_matches() and all(
            path.exists()
            for path in (
                DEFAULT_DESKTOP_DIR / "MicroClawDesktop.exe",
                DEFAULT_DESKTOP_DIR / "resources" / "app.asar",
            )
        )

    def _uninstaller_install_is_current(self) -> bool:
        if not self._build_install_identity_matches():
            return False
        try:
            source = resolve_uninstaller_bundle(
                frozen=getattr(sys, "frozen", False),
                executable=Path(sys.executable),
                app_dir=Path(__file__).resolve().parent.parent,
            )
            return bundles_match(source, Path.home() / ".openclaw")
        except UninstallerBundleError:
            return False

    def _entry_points_are_current(self) -> bool:
        if not self._build_install_identity_matches():
            return False
        desktop_exe = self._find_desktop_exe()
        if desktop_exe is None:
            return False
        desktop_shortcut = self._get_desktop_path() / "MicroClawDesktop.lnk"
        start_shortcut = self._get_start_menu_path() / "MicroClaw.lnk"
        if not desktop_shortcut.is_file() or not start_shortcut.is_file():
            return False
        try:
            import winreg

            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, self._UNINSTALL_REG_KEY)
            try:
                display_version, _ = winreg.QueryValueEx(key, "DisplayVersion")
                install_location, _ = winreg.QueryValueEx(key, "InstallLocation")
                uninstall_string, _ = winreg.QueryValueEx(key, "UninstallString")
                display_icon, _ = winreg.QueryValueEx(key, "DisplayIcon")
            finally:
                winreg.CloseKey(key)
        except OSError:
            return False
        expected_uninstaller = Path.home() / ".openclaw" / "MicroClawInstaller.exe"
        return (
            display_version == OPENCLAW_TARGET_VERSION
            and Path(install_location) == DEFAULT_DESKTOP_DIR
            and uninstall_string == f'"{expected_uninstaller}" --uninstall'
            and display_icon == str(desktop_exe)
        )

    def rollback(self):
        """Execute all registered rollback actions in reverse order."""
        if not self._rollback_actions:
            return
        self.log.step("正在清理已安装的组件…")
        for label, fn in reversed(self._rollback_actions):
            try:
                self.log.info(f"  回滚: {label}")
                fn()
            except Exception as e:
                self.log.warn(f"  回滚 '{label}' 失败: {e}")
        self._rollback_actions.clear()
        self.log.info("清理完成")

    # ────────────────────── Git ──────────────────────

    def ensure_git(self) -> bool:
        """Install Git if not already available."""
        git_dir = Path.home() / ".openclaw-git"
        git_path = shutil.which("git")
        if git_path and not Path(git_path).is_relative_to(git_dir):
            self._git_bin = str(Path(git_path).parent)
            self.log.info("git already in PATH")
            return True

        git_exe = self._find_managed_git(git_dir)
        if git_exe is not None:
            self._activate_managed_git(git_exe)
            self.log.info(f"Reusing managed Git: {git_exe}")
            return True

        self._select_download_mirror()
        self.log.step(f"Installing Git for Windows ({self._mirror_name})…")
        arch = self._get_arch()
        # Resolve latest Git version from npmmirror
        git_version = self._resolve_git_version()
        if not git_version:
            self.log.error("Could not resolve Git version")
            return False

        # Git for Windows release naming (verified against actual releases):
        #   x64:   PortableGit-{ver}-64-bit.7z.exe   (self-extracting)
        #   arm64: PortableGit-{ver}-arm64.7z.exe     (self-extracting)
        #   x86:   MinGit-{ver}-32-bit.zip            (zip — no 32-bit PortableGit since ~v2.50)
        use_mingit_zip = arch == "x86"
        if arch == "arm64":
            filename = f"PortableGit-{git_version}-arm64.7z.exe"
        elif arch == "x86":
            filename = f"MinGit-{git_version}-32-bit.zip"
        else:
            filename = f"PortableGit-{git_version}-64-bit.7z.exe"
        git_dir_existed = git_dir.exists()
        tmp_dir = None
        try:
            tmp_dir = Path(tempfile.mkdtemp(prefix="openclaw_git_"))
            dl_path = tmp_dir / filename

            if not self._download_git_installer(git_version, filename, dl_path):
                return False

            self.log.step("Extracting Git…")
            git_dir.mkdir(parents=True, exist_ok=True)

            if use_mingit_zip:
                # MinGit is a plain zip — extract directly
                with zipfile.ZipFile(dl_path, "r") as zf:
                    zf.extractall(git_dir)
            else:
                # PortableGit self-extracts with -o flag
                result = self._run(
                    [str(dl_path), "-o" + str(git_dir), "-y"],
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
                if result.returncode != 0:
                    raise RuntimeError(f"Git extraction exited with code {result.returncode}")

            git_exe = self._find_managed_git(git_dir)
            if git_exe is not None:
                self._activate_managed_git(git_exe)
                git_bin = str(git_exe.parent)
                self.log.success(f"Git installed to {git_dir}")

                # Register rollback
                def _rollback_git(d=str(git_dir), b=git_bin):
                    shutil.rmtree(d, ignore_errors=True)
                    self._remove_from_system_path(b)

                if not git_dir_existed:
                    self._register_rollback("删除 Git", _rollback_git)
                return True

            self.log.error("Git extraction failed — no working git.exe found")
            return False
        except Exception as e:
            self.log.error(f"Git install failed: {e}")
            return False
        finally:
            if tmp_dir is not None:
                shutil.rmtree(tmp_dir, ignore_errors=True)

    def _find_managed_git(self, git_dir: Path) -> Path | None:
        for directory in ("bin", "cmd"):
            executable = git_dir / directory / "git.exe"
            if not executable.is_file():
                continue
            try:
                result = self._run(
                    [str(executable), "--version"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                if result.returncode == 0 and result.stdout.strip().startswith("git version "):
                    return executable
            except (OSError, subprocess.SubprocessError):
                pass
            self.log.warn(f"Managed Git is unusable: {executable}")
        return None

    @staticmethod
    def _path_contains(value: str, directory: str) -> bool:
        def normalized(entry):
            return ntpath.normcase(ntpath.normpath(ntpath.expandvars(entry.strip().strip('"'))))

        return any(
            normalized(entry) == normalized(directory) for entry in value.split(";") if entry
        )

    def _activate_managed_git(self, executable: Path) -> None:
        git_bin = str(executable.parent)
        self._git_bin = git_bin
        current = os.environ.get("PATH", "")
        if not self._path_contains(current, git_bin):
            os.environ["PATH"] = git_bin + os.pathsep + current
        # PortableGit belongs to this user; do not require machine registry access.
        self._add_to_user_path(git_bin)

    def _git_download_bases(self) -> list[tuple[str, str]]:
        """Ordered, de-duplicated list of ``(mirror_name, git_mirror_base)``.

        The selected mirror is tried first, followed by ``GIT_MIRROR_FALLBACK_ORDER``
        so a single blocked CDN (e.g. a corporate ``NPM URL Block`` on npmmirror)
        no longer dead-ends the Git download.
        """
        ordered_names = [self._mirror_name, *GIT_MIRROR_FALLBACK_ORDER]
        bases: list[tuple[str, str]] = []
        seen: set[str] = set()
        for name in ordered_names:
            mirror = MIRRORS.get(name)
            if mirror is None:
                continue
            base = mirror["git_mirror_base"]
            if base not in seen:
                seen.add(base)
                bases.append((name, base))
        return bases

    def _download_git_installer(self, git_version: str, filename: str, dl_path: Path) -> bool:
        """Download the Git-for-Windows installer, falling through mirrors.

        A single mirror can be unreachable on a given network (corporate
        policies often block the npmmirror CDN with an SSL handshake failure),
        so we try each mirror in turn instead of failing on the first blocked
        host.
        """
        bases = self._git_download_bases()
        last_error = "no mirrors configured"
        for index, (name, base) in enumerate(bases, start=1):
            url = f"{base}/v{git_version}.windows.1/{filename}"
            self.log.info(f"Downloading Git from {name} ({index}/{len(bases)}): {url}")
            try:
                self._download_with_progress(url, dl_path)
            except Exception as error:
                last_error = str(error) or error.__class__.__name__
                self.log.warn(f"Git download from {name} failed ({last_error}); trying next mirror")
                dl_path.unlink(missing_ok=True)
                continue
            return True
        self.log.error(f"Could not download Git from any mirror. Last error: {last_error}")
        return False

    def _resolve_git_version(self) -> str | None:
        """Resolve latest Git for Windows version from GitHub."""
        import json

        try:
            url = "https://api.github.com/repos/git-for-windows/git/releases/latest"
            req = urllib.request.Request(url, headers={"User-Agent": "OpenClawDeployer/1.0"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = json.loads(resp.read())
            tag = data.get("tag_name", "")  # e.g. "v2.47.1.windows.1"
            ver = tag.lstrip("v").split(".windows")[0]  # "2.47.1"
            return ver
        except Exception:
            pass
        # Fallback: hardcoded recent version
        return "2.53.0"

    def _add_to_user_path(self, directory: str):
        """Persist a managed tool without requiring administrator permissions."""
        try:
            import winreg

            key = winreg.CreateKeyEx(
                winreg.HKEY_CURRENT_USER,
                "Environment",
                0,
                winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE,
            )
            try:
                try:
                    current, value_type = winreg.QueryValueEx(key, "Path")
                except FileNotFoundError:
                    current, value_type = "", winreg.REG_EXPAND_SZ
                if self._path_contains(current, directory):
                    return
                new_path = ";".join(filter(None, (current.rstrip(";"), directory)))
                winreg.SetValueEx(key, "Path", 0, value_type, new_path)
            finally:
                winreg.CloseKey(key)
            self.log.info(f"  Added to user PATH: {directory}")
            self._notify_environment_change()
        except Exception as e:
            self.log.warn(f"  Could not update user PATH: {e}")

    @staticmethod
    def _notify_environment_change():
        try:
            import ctypes

            result = ctypes.c_size_t()
            ctypes.windll.user32.SendMessageTimeoutW(
                0xFFFF,
                0x001A,
                0,
                ctypes.c_wchar_p("Environment"),
                0x0002,
                1000,
                ctypes.byref(result),
            )
        except Exception:
            pass

    def _remove_from_system_path(self, directory: str):
        """Remove a directory from both system and user PATH via registry.

        For system PATH, tries direct registry access first; if that fails
        (no admin), elevates via UAC to run a PowerShell snippet.
        For user PATH, no elevation is needed.
        """
        import winreg

        # ── User PATH (no elevation needed) ──
        try:
            key = winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Environment",
                0,
                winreg.KEY_READ | winreg.KEY_WRITE,
            )
            current, _ = winreg.QueryValueEx(key, "Path")
            parts = [p for p in current.split(";") if p.strip().lower() != directory.lower()]
            winreg.SetValueEx(key, "Path", 0, winreg.REG_EXPAND_SZ, ";".join(parts))
            winreg.CloseKey(key)
        except Exception:
            pass

        # ── System PATH (requires admin) ──
        try:
            key = winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE,
                r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
                0,
                winreg.KEY_ALL_ACCESS,
            )
            current, _ = winreg.QueryValueEx(key, "Path")
            parts = [p for p in current.split(";") if p.strip().lower() != directory.lower()]
            winreg.SetValueEx(key, "Path", 0, winreg.REG_EXPAND_SZ, ";".join(parts))
            winreg.CloseKey(key)
        except PermissionError:
            # Elevate via UAC
            self._remove_from_system_path_elevated(directory)
        except Exception:
            pass

    def _remove_from_system_path_elevated(self, directory: str):
        """Remove a directory from system PATH via an elevated PowerShell script."""
        # Escape for PowerShell — use single quotes around the directory
        safe_dir = directory.replace("'", "''")
        ps_script = (
            f"$regPath = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';"
            f"$cur = (Get-ItemProperty -Path $regPath -Name Path).Path;"
            f"$parts = $cur -split ';' | Where-Object {{ $_.Trim().ToLower() -ne '{safe_dir.lower()}' }};"
            f"Set-ItemProperty -Path $regPath -Name Path -Value ($parts -join ';');"
        )
        try:
            self._run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    f"Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden "
                    f"-ArgumentList '-NoProfile','-Command','{ps_script}'",
                ],
                capture_output=True,
                timeout=30,
            )
        except Exception:
            pass

    def _prepend_before_system_nodejs(self, directory: str):
        """Insert *directory* before any ``…\\nodejs\\`` entry in the system PATH.

        On Windows the effective PATH = system PATH + user PATH, so a
        ``C:\\Program Files\\nodejs\\`` entry in the system PATH always
        shadows anything the user PATH provides.  This method ensures our
        managed node directory is evaluated first.
        """
        try:
            import winreg

            key = winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE,
                r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
                0,
                winreg.KEY_ALL_ACCESS,
            )
            current, _ = winreg.QueryValueEx(key, "Path")
            parts = [p for p in current.split(";") if p]
            dir_lower = directory.lower()

            # Already present – nothing to do
            if dir_lower in (p.lower() for p in parts):
                winreg.CloseKey(key)
                return

            # Find the first …\nodejs\ entry and insert before it
            insert_idx = None
            for idx, p in enumerate(parts):
                if "nodejs" in p.lower():
                    insert_idx = idx
                    break

            if insert_idx is not None:
                parts.insert(insert_idx, directory)
            else:
                # No nodejs in system PATH – just prepend
                parts.insert(0, directory)

            winreg.SetValueEx(key, "Path", 0, winreg.REG_EXPAND_SZ, ";".join(parts))
            winreg.CloseKey(key)
            self.log.info(f"  Inserted {directory} before system nodejs in machine PATH")
        except PermissionError:
            # Elevate via UAC to update system PATH
            self._prepend_before_system_nodejs_elevated(directory)
        except Exception as e:
            self.log.warn(f"  Could not update system PATH: {e}")

    # ────────────────────── Node.js ──────────────────────

    def _prepend_before_system_nodejs_elevated(self, directory: str):
        """Insert directory before nodejs in system PATH via an elevated PowerShell script."""
        safe_dir = directory.replace("'", "''")
        ps_script = (
            f"$regPath = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';"
            f"$cur = (Get-ItemProperty -Path $regPath -Name Path).Path;"
            f"$parts = $cur -split ';' | Where-Object {{ $_ }};"
            f"$dirLower = '{safe_dir.lower()}';"
            f"if ($parts.ToLower() -contains $dirLower) {{ exit 0 }};"
            f"$idx = -1; for ($i=0; $i -lt $parts.Count; $i++) {{ if ($parts[$i] -match 'nodejs') {{ $idx = $i; break }} }};"
            f"if ($idx -ge 0) {{ $parts = $parts[0..($idx-1)] + '{safe_dir}' + $parts[$idx..($parts.Count-1)] }}"
            f"else {{ $parts = @('{safe_dir}') + $parts }};"
            f"Set-ItemProperty -Path $regPath -Name Path -Value ($parts -join ';');"
        )
        try:
            self._run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    f"Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden "
                    f"-ArgumentList '-NoProfile','-Command','{ps_script}'",
                ],
                capture_output=True,
                timeout=30,
            )
            self.log.info(f"  Inserted {directory} before system nodejs in machine PATH (elevated)")
        except Exception as e:
            self.log.warn(f"  Could not update system PATH (elevated): {e}")

    def _get_arch(self) -> str:
        """Return 'x64', 'x86', or 'arm64' based on platform."""
        machine = platform.machine().lower()
        if machine in ("amd64", "x86_64", "x64"):
            return "x64"
        if machine in ("arm64", "aarch64"):
            return "arm64"
        if machine in ("x86", "i386", "i686"):
            return "x86"
        return "x64"

    def _get_node_download_url(self, version: str) -> str:
        """Build the download URL for the official signed Node.js Windows MSI.

        Both nodejs.org and npmmirror host the Authenticode-signed installer
        at ``v{version}/node-v{version}-{arch}.msi`` (note: no ``-win-`` infix
        in the MSI naming, unlike the zip).
        """
        arch = self._get_arch()
        return f"{self._node_download_base}/v{version}/node-v{version}-{arch}.msi"

    def _node_download_bases(self) -> list[tuple[str, str]]:
        """Ordered, de-duplicated list of ``(mirror_name, node_download_base)``.

        The selected mirror is tried first, followed by ``NODE_MIRROR_FALLBACK_ORDER``
        so a single blocked CDN (e.g. a corporate ``NPM URL Block`` on
        npmmirror) no longer dead-ends the Node.js download.
        """
        ordered_names = [self._mirror_name, *NODE_MIRROR_FALLBACK_ORDER]
        bases: list[tuple[str, str]] = []
        seen: set[str] = set()
        for name in ordered_names:
            mirror = MIRRORS.get(name)
            if mirror is None:
                continue
            base = mirror["node_download_base"]
            if base not in seen:
                seen.add(base)
                bases.append((name, base))
        return bases

    def _download_and_verify_node_msi(self, version: str, msi_path: Path) -> bool:
        """Download the Node.js MSI, falling through mirrors until one works.

        A single mirror can be unreachable on a given network (corporate
        policies often block the npmmirror CDN with an SSL handshake failure),
        so we try each mirror in turn instead of failing on the first blocked
        host. Every candidate download is SHA256-verified against the official
        checksums before it is accepted (fail-closed).
        """
        bases = self._node_download_bases()
        last_error = "no mirrors configured"
        for index, (name, base) in enumerate(bases, start=1):
            self._node_download_base = base
            url = self._get_node_download_url(version)
            self.log.info(f"Downloading Node.js from {name} ({index}/{len(bases)}): {url}")
            try:
                self._download_with_progress(url, msi_path)
            except Exception as error:
                last_error = str(error) or error.__class__.__name__
                self.log.warn(
                    f"Node.js download from {name} failed ({last_error}); trying next mirror"
                )
                msi_path.unlink(missing_ok=True)
                continue
            if not self._verify_node_sha256(version, msi_path):
                last_error = "SHA256 verification failed"
                self.log.warn(f"Node.js MSI from {name} failed verification; trying next mirror")
                msi_path.unlink(missing_ok=True)
                continue
            return True
        self.log.error(
            f"Could not download a verified Node.js MSI from any mirror. Last error: {last_error}"
        )
        return False

    def _resolve_latest_version(self, major: str) -> str:
        """Resolve '26' to the latest supported specific version like '26.1.0'."""
        self.log.debug(f"Resolving latest Node.js {major}.x version…")
        import json
        import re

        # Method 1: Use a nodejs.org-compatible version index (most reliable).
        # Try the official host first, then Huawei's verbatim mirror so version
        # resolution still works on networks that block nodejs.org.
        for url in (
            "https://nodejs.org/dist/index.json",
            "https://repo.huaweicloud.com/nodejs/index.json",
        ):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "OpenClawDeployer/1.0"})
                resp = urllib.request.urlopen(req, timeout=15)
                with resp:
                    data = json.loads(resp.read())
                for entry in data:
                    ver = entry.get("version", "").removeprefix("v")
                    if ver.startswith(f"{major}.") and is_supported_node_version(ver):
                        self.log.debug(f"Resolved from {url}: {ver}")
                        return ver
            except Exception as e:
                self.log.debug(f"version index {url} resolve failed: {e}")

        # Method 2: Scrape npmmirror directory listing
        try:
            url = f"{self._node_download_base}/latest-v{major}.x/"
            req = urllib.request.Request(url, headers={"User-Agent": "OpenClawDeployer/1.0"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                html = resp.read().decode("utf-8", errors="replace")
            arch = self._get_arch()
            pattern = rf"node-v({major}\.\d+\.\d+)-win-{arch}\.zip"
            matches = [v for v in re.findall(pattern, html) if is_supported_node_version(v)]
            if matches:
                best = max(matches, key=lambda v: tuple(int(x) for x in v.split(".")))
                self.log.debug(f"Resolved from npmmirror: {best}")
                return best
        except Exception as e:
            self.log.debug(f"npmmirror resolve failed: {e}")

        # Fallback — use the pinned supported Node.js release.
        fallback = NODE_FALLBACK_VERSION
        self.log.warn(f"Could not resolve version, using fallback: {fallback}")
        return fallback

    def check_node_windows(self) -> bool:
        """Check if a suitable Node.js is available on Windows.

        Accept a supported managed install or a system Node in a standard
        installation directory, provided npm is also available.
        """
        # Check our managed install first — only this is authoritative
        managed_node = self.node_dir / "node.exe"
        if managed_node.exists():
            ver = self._get_node_version(str(managed_node))
            if ver and is_supported_node_version(ver):
                self.log.info(f"Node.js (managed) found: {ver}")
                self._node_bin = managed_node.parent
                # Verify npm is also available — a partial install (e.g. after
                # uninstall + reinstall with AV interference) may leave node.exe
                # but no npm.  _get_npm_path will auto-regenerate the shim if
                # the npm module exists but npm.cmd is missing.
                if not self._get_npm_path():
                    self.log.warn("Node.js found but npm is missing — will reinstall")
                    return False
                return True
            elif ver:
                self.log.info(
                    "Managed Node.js "
                    f"{ver} is unsupported (need {NODE_ENGINE_RANGE}; Node 26 recommended), "
                    "will reinstall"
                )

        # Log system node for diagnostics. Accept it when it lives at a
        # standard, Authenticode-trusted location (Program Files or the
        # per-user MSI path) and satisfies our minimum version — reinstalling
        # over a healthy system Node only causes Defender scoring noise and
        # version churn.
        node_path = shutil.which("node")
        if node_path:
            ver = self._get_node_version(node_path)
            if ver:
                resolved = Path(node_path).resolve()
                parent = resolved.parent
                is_standard = any(
                    parent == std.resolve() if std.exists() else parent == std
                    for std in _STANDARD_NODE_DIRS
                )
                if is_standard and is_supported_node_version(ver):
                    self.log.info(f"Node.js (system) accepted: {ver} at {node_path}")
                    # Pin the discovered directory so all later logic
                    # (PATH and npm prefix) targets the
                    # actual install location rather than the configured
                    # default.
                    self.node_dir = parent
                    self._node_bin = parent
                    if not self._get_npm_path():
                        self.log.warn(
                            "System Node.js found but npm is missing — will install managed copy"
                        )
                        return False
                    return True
                self.log.info(
                    f"Node.js (system) found: {ver} at {node_path} (will install managed copy)"
                )

        return False

    def _installed_node_major(self) -> int | None:
        """Highest major version of any Node.js already installed on the box.

        The Node.js MSI is authored as per-machine and enforces a launch
        condition that refuses to install an *older* product version over a
        newer one (``A later version of Node.js is already installed`` ->
        exit 1603). So we must never target a major below what is already
        present. We inspect both the PATH ``node`` and the standard MSI
        install directories.
        """
        candidates: list[str] = []
        on_path = shutil.which("node")
        if on_path:
            candidates.append(on_path)
        for std in _STANDARD_NODE_DIRS:
            exe = std / "node.exe"
            if exe.exists():
                candidates.append(str(exe))

        majors: list[int] = []
        for exe in candidates:
            ver = self._get_node_version(exe)
            if ver:
                match = re.match(r"v?(\d+)\.", ver)
                if match:
                    majors.append(int(match.group(1)))
        return max(majors) if majors else None

    def _resolve_target_node_version(self) -> str:
        """Resolve the Node.js version to install, never downgrading.

        Starts from the configured target line (``self.node_version``, default
        ``26``) but bumps up to the major of any already-installed Node when
        that is higher, so the per-machine MSI performs an upgrade rather than
        a blocked downgrade.
        """
        target_line = str(self.node_version)
        target_major = int(target_line) if re.fullmatch(r"[1-9][0-9]*", target_line) else 26
        if target_major < 24 or target_major == 25:
            target_major = 26

        installed_major = self._installed_node_major()
        if installed_major is not None and installed_major > target_major:
            self.log.info(
                f"Node.js v{installed_major}.x is already installed; targeting the "
                f"{installed_major}.x line instead of {target_major}.x — the MSI refuses "
                "to install an older version over a newer one."
            )
            target_major = installed_major
        if target_major == 25:
            target_major = 26

        version = self._resolve_latest_version(str(target_major))
        if not is_supported_node_version(version):
            raise NodeInstallBlocked(
                f"Resolved Node.js {version!r} is unsupported by OpenClaw "
                f"{OPENCLAW_TARGET_VERSION}; need {NODE_ENGINE_RANGE}."
            )
        if installed_major is not None and int(version.split(".")[0]) < installed_major:
            raise NodeInstallBlocked(
                f"Could not resolve a supported Node.js {installed_major}.x or newer release; "
                f"refusing to downgrade to {version}. Retry when the version index is available."
            )
        return version

    def install_node_windows(self) -> bool:
        """Download and install Node.js on Windows via the official signed MSI.

        Uses ``msiexec`` to install the Authenticode-signed Node.js MSI to a
        per-user, standard path (``%LocalAppData%\\Programs\\nodejs\\`` by
        default).  This avoids triggering Windows Defender's behavior-based
        detections that the previous zip-extract-to-dotfolder approach
        produced on some configurations.
        """
        self._select_download_mirror()
        self.log.step(f"Installing Node.js on Windows ({self._mirror_name})…")
        existing_node_directory = self.node_dir.exists()

        version = self._resolve_target_node_version()
        if not _VERSION_RE.fullmatch(version) or not is_supported_node_version(version):
            self.log.error(
                f"Unsupported resolved Node.js version: {version!r}; need {NODE_ENGINE_RANGE}"
            )
            return False
        self.log.info(f"Resolved version: v{version}")

        tmp_dir: Path | None = None
        try:
            tmp_dir = Path(tempfile.mkdtemp(prefix="openclaw_node_"))
            msi_path = tmp_dir / f"node-v{version}-{self._get_arch()}.msi"

            # Download from the first reachable mirror; each candidate is
            # SHA256-verified before we accept it.
            if not self._download_and_verify_node_msi(version, msi_path):
                return False

            # Install via msiexec to the standard per-machine location
            # (C:\Program Files\nodejs by default).  The Node.js MSI is
            # authored as per-machine only — passing MSIINSTALLPERUSER=1
            # fails with exit code 1603.  We elevate via UAC so unprivileged
            # users still get a non-interactive install.
            self.log.step("Installing Node.js (msiexec)…")
            install_dir = str(self.node_dir).rstrip("\\")
            log_path = tmp_dir / "msi-install.log"
            msi_args = (
                f'/i "{msi_path}" /qn /norestart '
                f'INSTALLDIR="{install_dir}\\" '
                f"ADDLOCAL=NodeRuntime,npm "
                f'/L*V "{log_path}"'
            )
            # Use PowerShell Start-Process -Verb RunAs to elevate.  -Wait
            # blocks until msiexec exits and -PassThru lets us read the
            # exit code; -WindowStyle Hidden keeps the UAC-spawned console
            # off-screen.
            ps_cmd = (
                "$ErrorActionPreference = 'Stop'; "
                "try { "
                "$p = Start-Process -FilePath msiexec.exe "
                f"-ArgumentList '{msi_args}' "
                "-Verb RunAs -Wait -PassThru -WindowStyle Hidden; "
                "if ($null -eq $p) { throw 'Failed to start elevated msiexec process.' }; "
                "exit [int]$p.ExitCode "
                "} catch { "
                "[Console]::Error.WriteLine($_.Exception.Message); "
                "exit 1 "
                "}"
            )
            try:
                result = self._run(
                    [
                        "powershell.exe",
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        ps_cmd,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=600,
                )
            except subprocess.TimeoutExpired:
                self.log.error("msiexec timed out after 10 minutes")
                return False

            # msiexec exit codes: 0 = success, 3010 = success + reboot required
            if result.returncode not in (0, 3010):
                process_error = (result.stderr or result.stdout or "").strip()
                if process_error:
                    self.log.error(f"Could not start elevated Node.js installer: {process_error}")
                if not log_path.exists():
                    self.log.error(
                        "Node.js installer did not start. Approve the Windows UAC prompt and retry."
                    )
                self.log.error(f"msiexec exited with code {result.returncode}; see log: {log_path}")
                # Surface a short tail of the log to help diagnose.
                msi_log = ""
                try:
                    msi_log = log_path.read_text(encoding="utf-16-le", errors="replace")
                    for line in msi_log.splitlines()[-20:]:
                        self.log.debug(f"  msi: {line}")
                except Exception:
                    pass
                # A launch-condition failure (e.g. a newer Node is already
                # installed and the MSI refuses to downgrade) is deterministic —
                # retrying only re-prompts UAC and fails again, so bail out.
                if "later version" in msi_log.lower() or "LaunchConditions" in msi_log:
                    raise NodeInstallBlocked(
                        "A newer version of Node.js is already installed and the installer "
                        "cannot replace it. Uninstall the existing Node.js (or install a "
                        "matching/newer version) and run MicroClaw again."
                    )
                return False

            node_exe = self.node_dir / "node.exe"
            if not node_exe.exists():
                self.log.error(f"MSI install reported success but node.exe missing at {node_exe}")
                return False

            self._node_bin = self.node_dir

            ver = self._get_node_version(str(node_exe))
            if not ver or not is_supported_node_version(ver):
                self.log.error(
                    f"Node.js installed but verification failed: {ver!r} (need {NODE_ENGINE_RANGE})"
                )
                return False

            self.log.success(f"Node.js {ver} installed to {self.node_dir}")

            # Removing an upgraded prerequisite would also delete the restored
            # OpenClaw package when npm's prefix shares this directory.
            if existing_node_directory:
                self.log.info("Preserving the existing Node.js directory during upgrade rollback.")
                return True

            # Record that MicroClaw owns this Node install so the uninstaller
            # knows it's safe to remove.  Without this marker, uninstall
            # preserves any Node.js it finds (assumes user-installed).
            self._mark_node_owned_by_microclaw(self.node_dir)

            # Register rollback: msiexec /x by MSI file, elevated.
            def _rollback_node(msi=str(msi_path), d=str(self.node_dir)):
                try:
                    ps = (
                        f"$p = Start-Process -FilePath msiexec.exe "
                        f"-ArgumentList '/x \"{msi}\" /qn /norestart' "
                        f"-Verb RunAs -Wait -PassThru -WindowStyle Hidden; "
                        f"exit $p.ExitCode"
                    )
                    self._run(
                        [
                            "powershell.exe",
                            "-NoProfile",
                            "-NonInteractive",
                            "-Command",
                            ps,
                        ],
                        capture_output=True,
                        timeout=300,
                    )
                except Exception:
                    pass
                # Best-effort: remove any residual files
                shutil.rmtree(d, ignore_errors=True)

            self._register_rollback("删除 Node.js", _rollback_node)
            return True

        except NodeInstallBlocked:
            # Deterministic, non-retryable — propagate so the pipeline stops
            # instead of re-prompting UAC on every retry.
            raise
        except Exception as e:
            self.log.error(f"Node.js install failed: {e}")
            return False
        finally:
            # Keep the MSI around if install failed so the rollback can use
            # it; otherwise drop the temp dir.
            if tmp_dir and self._node_bin is not None:
                shutil.rmtree(tmp_dir, ignore_errors=True)

    def _download_with_progress(self, url: str, dest: Path):
        """Download a URL with progress logging."""
        req = urllib.request.Request(url, headers={"User-Agent": "OpenClawDeployer/1.0"})
        with urllib.request.urlopen(req, timeout=120) as resp:
            total = int(resp.headers.get("Content-Length", 0))
            total_mb = total / (1024 * 1024) if total else 0
            downloaded = 0
            last_pct = -1

            with open(dest, "wb") as f:
                while True:
                    chunk = resp.read(256 * 1024)  # 256KB chunks
                    if not chunk:
                        break
                    f.write(chunk)
                    downloaded += len(chunk)
                    if total:
                        pct = int(downloaded * 100 / total)
                        if pct >= last_pct + 10:
                            self.log.info(
                                f"  Downloading… {downloaded // (1024 * 1024):.0f}"
                                f" / {total_mb:.0f} MB ({pct}%)"
                            )
                            last_pct = pct

        self.log.info(f"  Download complete: {downloaded // (1024 * 1024):.0f} MB")

    def _verify_node_sha256(self, version: str, installer_path: Path) -> bool:
        """Verify the downloaded Node.js MSI against official SHASUMS256.txt."""

        arch = self._get_arch()
        filename = f"node-v{version}-{arch}.msi"

        # Compute local hash
        sha = hashlib.sha256()
        with open(installer_path, "rb") as f:
            for chunk in iter(lambda: f.read(256 * 1024), b""):
                sha.update(chunk)
        local_hash = sha.hexdigest()

        # Fetch official SHASUMS256.txt (try nodejs.org first, then npmmirror)
        shasums_urls = [
            f"https://nodejs.org/dist/v{version}/SHASUMS256.txt",
            f"{self._node_download_base}/v{version}/SHASUMS256.txt",
        ]
        for url in shasums_urls:
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "OpenClawDeployer/1.0"})
                resp = urllib.request.urlopen(req, timeout=15)
                with resp:
                    shasums = resp.read().decode("utf-8")
                for line in shasums.splitlines():
                    parts = line.strip().split()
                    if len(parts) >= 2 and parts[1].strip() == filename:
                        expected = parts[0].strip()
                        if local_hash == expected:
                            self.log.success(f"SHA256 verified: {local_hash[:16]}…")
                            return True
                        else:
                            self.log.error(
                                f"SHA256 mismatch!\n"
                                f"  Expected: {expected}\n"
                                f"  Got:      {local_hash}"
                            )
                            return False
                self.log.warn(f"Filename {filename} not found in SHASUMS256 from {url}")
            except Exception as e:
                self.log.debug(f"SHASUMS256 fetch from {url} failed: {e}")
                continue

        self.log.error(
            "Could not fetch SHASUMS256.txt — aborting to prevent installing unverified binaries"
        )
        return False  # Fail-closed: refuse to install unverified binaries

    # ────────────────────── npm config ──────────────────────

    def _save_npm_registry_config(self, registry: str) -> None:
        target = DEFAULT_DESKTOP_DIR / "install-state" / REGISTRY_CONFIG_NAME
        write_install_manifest(target, {"schema": 1, "registry": normalize_npm_registry(registry)})

    def setup_npm_mirror(self) -> bool:
        """Persist only MicroClaw's source; child env overrides ambient npm registry."""
        try:
            registry = self._desired_npm_registry()
            self._save_npm_registry_config(registry)
            self.log.success(f"MicroClaw npm source → {urllib.parse.urlsplit(registry).netloc}")
            return True
        except (OSError, ValueError):
            self.log.error("MicroClaw npm source could not be configured")
            return False

    # ────────────────────── OpenClaw ──────────────────────

    def _openclaw_search_roots(self) -> list[Path]:
        """Return package roots in the same precedence used by the desktop."""
        appdata = Path(os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming"))
        local_appdata = Path(
            os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        )
        program_files = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
        candidates = [
            getattr(self, "install_prefix", None),
            Path.home() / ".openclaw-node",
            appdata / "npm",
            program_files / "nodejs",
            local_appdata / "Programs" / "nodejs",
            self.node_dir,
        ]
        roots: list[Path] = []
        for candidate in candidates:
            if candidate is None:
                continue
            path = Path(candidate).resolve(strict=False)
            if path not in roots:
                roots.append(path)
        return roots

    @staticmethod
    def _openclaw_installation_at_prefix(prefix: Path) -> OpenClawInstallation | None:
        prefix = prefix.resolve(strict=False)
        for package_dir in (
            prefix / "node_modules" / "openclaw",
            prefix / "lib" / "node_modules" / "openclaw",
        ):
            package_json = package_dir / "package.json"
            if not package_json.exists():
                continue
            try:
                package = json.loads(package_json.read_text(encoding="utf-8"))
                version = package["version"]
            except (OSError, KeyError, TypeError, json.JSONDecodeError):
                continue
            if not isinstance(version, str) or not version:
                continue
            entry = package_dir / "openclaw.mjs"
            if not entry.exists():
                entry = package_dir / "dist" / "index.js"
            if not entry.exists():
                continue
            return OpenClawInstallation(
                version=version,
                prefix=prefix,
                package_dir=package_dir,
                entry_path=entry,
                shim_paths=tuple(
                    prefix / name for name in ("openclaw", "openclaw.cmd", "openclaw.ps1")
                ),
            )
        return None

    def _detect_openclaw_installation(self) -> OpenClawInstallation | None:
        if self.use_bundled_runtime:
            bundled = self._openclaw_installation_at_prefix(self._bundled_runtime_path())
            if bundled is not None:
                return bundled
        for root in self._openclaw_search_roots():
            installation = self._openclaw_installation_at_prefix(root)
            if installation is not None:
                return installation
        return None

    def check_openclaw_windows(self) -> bool:
        """Return whether the exact pinned OpenClaw package is installed."""
        try:
            if PackageManagerUpgrade.pending(DEFAULT_DESKTOP_DIR) is not None:
                self.log.info("OpenClaw package replacement still needs repair/migration.")
                return False
        except (OSError, ValueError) as error:
            self.log.error(f"Cannot inspect OpenClaw package upgrade recovery: {error}")
            return False
        installation = self._detect_openclaw_installation()
        if installation is None:
            return False
        self.log.info(f"OpenClaw found on Windows: {installation.version}")
        if installation.version != OPENCLAW_TARGET_VERSION:
            self.log.info(
                f"OpenClaw {installation.version} requires upgrade to {OPENCLAW_TARGET_VERSION}"
            )
            return False
        self.install_prefix = installation.prefix
        return True

    @staticmethod
    def _is_tcp_port_open(port: int) -> bool:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                return True
        except OSError:
            return False

    def _find_active_state_owner(self) -> dict | None:
        state_dir = (Path.home() / ".openclaw").resolve()
        lock_dir = (
            Path.home() / "AppData" / "Local" / "OpenClaw" / "locks" / "openclaw-state-owners"
        )
        for lock_path in lock_dir.glob("state.*.lock"):
            if not re.fullmatch(r"state\.[0-9a-f]{16}\.lock", lock_path.name):
                continue
            try:
                payload = json.loads(lock_path.read_text(encoding="utf-8"))
                if not isinstance(payload, dict) or payload.get("role") != "gateway":
                    continue
                if "stateOwnerKind" in payload:
                    continue
                owner_state_dir = payload.get("stateDir")
                if (
                    not isinstance(owner_state_dir, str)
                    or Path(owner_state_dir).resolve() != state_dir
                ):
                    continue
                namespace = payload.get("processNamespace")
                if namespace is not None and (
                    not isinstance(namespace, dict)
                    or namespace.get("platform") != "win32"
                    or not isinstance(namespace.get("host"), str)
                    or namespace["host"].casefold() != platform.node().casefold()
                ):
                    continue
                pid = payload.get("pid")
                start_time = payload.get("startTime")
                if (
                    not isinstance(pid, int)
                    or isinstance(pid, bool)
                    or pid <= 0
                    or not isinstance(start_time, (int, float))
                    or isinstance(start_time, bool)
                    or not process_is_alive(pid)
                ):
                    continue
                recorded_start = datetime.fromtimestamp(start_time / 1000, UTC)
                process_start = process_started_at(pid)
                if process_start is None:
                    continue
                if process_start.tzinfo is None:
                    process_start = process_start.replace(tzinfo=UTC)
                if abs((recorded_start - process_start).total_seconds()) > 0.01:
                    continue
            except (OSError, ValueError, TypeError, OverflowError):
                continue
            return {**payload, "lockPath": None}
        return None

    def _find_active_gateway_lock(self) -> dict | None:
        state_owner = self._find_active_state_owner()
        if state_owner is not None:
            return state_owner
        local_appdata = Path(
            os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        )
        lock_dir = local_appdata / "Temp" / "openclaw"
        if not lock_dir.is_dir():
            return None
        for lock_path in lock_dir.glob("gateway.*.lock"):
            try:
                payload = json.loads(lock_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(payload, dict):
                continue
            pid = payload.get("pid")
            port = payload.get("port")
            has_declared_port = (
                isinstance(port, int) and not isinstance(port, bool) and 1 <= port <= 65535
            )
            port_active = has_declared_port and self._is_tcp_port_open(port)
            pid_active = False
            if isinstance(pid, int) and process_is_alive(pid):
                try:
                    lock_created_at = datetime.fromisoformat(
                        str(payload.get("createdAt")).replace("Z", "+00:00")
                    )
                    if lock_created_at.tzinfo is None:
                        lock_created_at = lock_created_at.replace(tzinfo=UTC)
                    process_created_at = process_started_at(pid)
                    if process_created_at is not None:
                        if process_created_at.tzinfo is None:
                            process_created_at = process_created_at.replace(tzinfo=UTC)
                        pid_active = (
                            abs(
                                (
                                    lock_created_at.astimezone(UTC)
                                    - process_created_at.astimezone(UTC)
                                ).total_seconds()
                            )
                            <= 300
                        )
                except (TypeError, ValueError):
                    pid_active = False
            active = port_active or pid_active
            if active:
                return {**payload, "lockPath": str(lock_path)}
        return None

    def _find_listening_pid(self, port: int) -> int | None:
        try:
            result = self._run(
                ["netstat", "-ano", "-p", "tcp"],
                capture_output=True,
                text=True,
                timeout=10,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        if result.returncode != 0:
            return None
        for line in result.stdout.splitlines():
            columns = line.split()
            if len(columns) < 5 or columns[0].upper() != "TCP":
                continue
            if columns[3].upper() != "LISTENING":
                continue
            local_address = columns[1].rsplit(":", 1)
            if len(local_address) != 2 or local_address[1] != str(port):
                continue
            try:
                pid = int(columns[4])
            except ValueError:
                continue
            if pid > 0:
                return pid
        return None

    def get_active_gateway(self) -> ActiveGateway | None:
        port = int(self.cfg.get("gateway.port", 18789))
        active_lock = self._find_active_gateway_lock()
        port_open = self._is_tcp_port_open(port)
        if not port_open and active_lock is None:
            return None

        pid = active_lock.get("pid") if active_lock else None
        if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
            pid = self._find_listening_pid(port) if port_open else None
        lock_port = active_lock.get("port") if active_lock else None
        if (
            isinstance(lock_port, int)
            and not isinstance(lock_port, bool)
            and 1 <= lock_port <= 65535
        ):
            port = lock_port
        lock_path = active_lock.get("lockPath") if active_lock else None
        return ActiveGateway(
            pid=pid,
            port=port,
            lock_path=Path(lock_path) if isinstance(lock_path, str) else None,
        )

    def _process_snapshot(self) -> dict[int, _ProcessInfo]:
        command = (
            "Get-CimInstance Win32_Process | "
            "Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress"
        )
        try:
            result = self._run(
                ["powershell", "-NoProfile", "-NonInteractive", "-Command", command],
                capture_output=True,
                text=True,
                timeout=15,
            )
        except (OSError, subprocess.SubprocessError):
            return {}
        if result.returncode != 0 or not result.stdout.strip():
            return {}
        try:
            payload = json.loads(result.stdout)
        except json.JSONDecodeError:
            return {}
        rows = payload if isinstance(payload, list) else [payload]
        snapshot: dict[int, _ProcessInfo] = {}
        for row in rows:
            if not isinstance(row, dict):
                continue
            pid = row.get("ProcessId")
            parent_pid = row.get("ParentProcessId")
            name = row.get("Name")
            command_line = row.get("CommandLine")
            if (
                isinstance(pid, int)
                and not isinstance(pid, bool)
                and pid > 0
                and isinstance(parent_pid, int)
                and not isinstance(parent_pid, bool)
                and isinstance(name, str)
            ):
                snapshot[pid] = _ProcessInfo(
                    parent_pid=parent_pid,
                    name=name,
                    command_line=command_line if isinstance(command_line, str) else "",
                )
        return snapshot

    def _find_managing_desktop_pid(
        self,
        gateway_pid: int,
        snapshot: dict[int, _ProcessInfo] | None = None,
    ) -> int | None:
        snapshot = snapshot if snapshot is not None else self._process_snapshot()
        current_pid = gateway_pid
        visited: set[int] = set()
        while current_pid > 0 and current_pid not in visited:
            visited.add(current_pid)
            process = snapshot.get(current_pid)
            if process is None:
                return None
            if process.name.casefold() in {"microclawdesktop.exe", "openclaw.exe"}:
                return current_pid
            current_pid = process.parent_pid
        return None

    @staticmethod
    def _desktop_process_roots(snapshot: dict[int, _ProcessInfo]) -> tuple[int, ...]:
        managed_names = {"microclawdesktop.exe", "openclaw.exe"}
        managed_pids = {
            pid for pid, process in snapshot.items() if process.name.casefold() in managed_names
        }
        return tuple(
            sorted(pid for pid in managed_pids if snapshot[pid].parent_pid not in managed_pids)
        )

    @staticmethod
    def _is_openclaw_gateway_process(
        pid: int,
        snapshot: dict[int, _ProcessInfo],
    ) -> bool:
        process = snapshot.get(pid)
        if process is None:
            return False
        if process.name.casefold() in {"microclawdesktop.exe", "openclaw.exe"}:
            return True
        return "openclaw" in process.command_line.casefold()

    def get_active_installation(self) -> ActiveInstallation | None:
        gateway = self.get_active_gateway()
        snapshot = self._process_snapshot()
        target_pids = set(self._desktop_process_roots(snapshot))

        if gateway is not None and gateway.pid is not None:
            desktop_pid = self._find_managing_desktop_pid(gateway.pid, snapshot)
            if desktop_pid is not None:
                target_pids.add(desktop_pid)
            elif gateway.lock_path is not None or self._is_openclaw_gateway_process(
                gateway.pid, snapshot
            ):
                target_pids.add(gateway.pid)

        if gateway is None and not target_pids:
            return None
        return ActiveInstallation(pids=tuple(sorted(target_pids)), gateway=gateway)

    def stop_active_installation_for_upgrade(self, active: ActiveInstallation) -> bool:
        if not active.pids:
            gateway = active.gateway
            port = gateway.port if gateway is not None else int(self.cfg.get("gateway.port", 18789))
            self.log.error(
                f"Port {port} is in use, but the owning process could not be safely "
                "identified as MicroClaw/OpenClaw."
            )
            return False

        if os.getpid() in active.pids:
            self.log.error("Refusing to stop the installer process while preparing the upgrade.")
            return False

        self.log.step("Closing the running MicroClaw/OpenClaw instance…")
        if active.gateway is not None:
            try:
                self._run(
                    ["schtasks", "/End", "/TN", "OpenClaw Gateway"],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
            except (OSError, subprocess.SubprocessError):
                pass

        for target_pid in active.pids:
            try:
                result = self._run(
                    ["taskkill", "/PID", str(target_pid), "/T", "/F"],
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
            except (OSError, subprocess.SubprocessError) as error:
                self.log.error(f"Could not close MicroClaw/OpenClaw: {error}")
                return False
            if result.returncode != 0 and process_is_alive(target_pid):
                detail = result.stderr.strip() or result.stdout.strip()
                self.log.error(f"Could not close MicroClaw/OpenClaw: {detail}")
                return False

        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            pids_stopped = not any(process_is_alive(pid) for pid in active.pids)
            gateway = active.gateway
            port_stopped = gateway is None or not self._is_tcp_port_open(gateway.port)
            if pids_stopped and port_stopped:
                break
            time.sleep(0.5)
        else:
            self.log.error(
                "MicroClaw/OpenClaw restarted or did not close. "
                "Exit it from the system tray and retry."
            )
            return False

        if self.get_active_installation() is not None:
            self.log.error(
                "MicroClaw/OpenClaw restarted during shutdown. "
                "Exit it from the system tray and retry."
            )
            return False
        if gateway is not None and gateway.lock_path is not None:
            try:
                gateway.lock_path.unlink(missing_ok=True)
            except OSError as error:
                self.log.warn(f"Could not remove stale Gateway lock: {error}")
        self.log.success("MicroClaw/OpenClaw closed; continuing installation")
        return True

    def _gateway_is_stopped_for_upgrade(self) -> bool:
        active_gateway = self.get_active_gateway()
        if active_gateway is not None:
            owner = f" (pid {active_gateway.pid})" if active_gateway.pid is not None else ""
            self.log.error(
                f"OpenClaw Gateway is active{owner}. Exit MicroClaw and standalone "
                "OpenClaw before upgrading."
            )
            return False
        return True

    def _discard_failed_transaction(
        self, transaction: OpenClawUpgradeTransaction, reason: str
    ) -> None:
        """Abandon a transaction whose rollback failed so future installs work.

        Leaving it in ``rollback-failed`` keeps the manifest recoverable and
        retains the upgrade lock, which permanently blocks every subsequent
        install with ``UpgradeInProgressError``. Discarding clears that state;
        the live installation is left as-is and later steps reinstall OpenClaw.
        """
        self.log.warn(
            f"OpenClaw upgrade rollback could not complete ({reason}); discarding "
            "transaction state so future installs are not blocked. The existing "
            "OpenClaw installation was left in place."
        )
        try:
            transaction.discard()
        except Exception as discard_error:
            self.log.error(f"Failed to discard OpenClaw upgrade transaction: {discard_error}")

    def _rollback_openclaw_transaction(self, transaction: OpenClawUpgradeTransaction) -> bool:
        transaction.progress_callback = self.progress_callback
        process: subprocess.Popen | None = None
        try:
            original_phase = transaction.manifest.phase
            transaction.rollback()
            if transaction.manifest.phase == UpgradePhase.ROLLED_BACK:
                return True
            if (
                original_phase == UpgradePhase.BACKING_UP
                or transaction.manifest.backup_mode == UpgradeBackupMode.MANAGED_STATE
            ):
                transaction.complete_rollback()
                return True
            source_version = transaction.manifest.source_version
            if source_version is not None:
                process = self._start_validation_gateway(expected_version=source_version)
                if not self._validate_gateway_health():
                    self.log.error(
                        "Previous OpenClaw Gateway did not become healthy after rollback"
                    )
                    self._discard_failed_transaction(
                        transaction, "restored gateway did not become healthy"
                    )
                    return False
            transaction.complete_rollback()
            return True
        except Exception as error:
            self.log.error(
                f"Failed to restore OpenClaw backup at {transaction.backup_dir}: {error}"
            )
            self._discard_failed_transaction(transaction, str(error) or error.__class__.__name__)
            return False
        finally:
            self._stop_validation_gateway(process)

    def recover_interrupted_openclaw_upgrade(self) -> bool:
        if not self._gateway_is_stopped_for_upgrade():
            return False
        try:
            transaction = OpenClawUpgradeTransaction.load(DEFAULT_DESKTOP_DIR)
        except UpgradeInProgressError as error:
            self.log.error(str(error))
            return False
        if transaction is None or transaction.manifest.phase not in RECOVERABLE_PHASES:
            return True
        self.log.warn("Recovering interrupted OpenClaw upgrade before continuing")
        if not self._gateway_is_stopped_for_upgrade():
            transaction.close()
            return False
        return self._rollback_openclaw_transaction(transaction)

    def prepare_openclaw_upgrade(self) -> bool:
        """Back up MicroClaw-managed files after the official core update finishes."""
        if self.use_bundled_runtime:
            return self._begin_bundled_upgrade()
        self._weixin_policy_snapshot = None
        self._weixin_policy_restore_pending = False
        self._weixin_registration_verified = False
        self._uninstaller_current_for_upgrade = None
        if not self._gateway_is_stopped_for_upgrade():
            return False
        if not self.recover_interrupted_openclaw_upgrade():
            return False
        installation = self._detect_openclaw_installation()
        if not self._gateway_is_stopped_for_upgrade():
            return False
        if installation is None or installation.version != OPENCLAW_TARGET_VERSION:
            self.log.error(
                "OpenClaw must reach the target version before backing up MicroClaw files"
            )
            return False
        prefix = (
            installation.prefix if installation is not None else self._choose_npm_install_prefix()
        )
        source = installation or OpenClawInstallation(
            version="",
            prefix=prefix,
            package_dir=prefix / "node_modules" / "openclaw",
            entry_path=prefix / "node_modules" / "openclaw" / "openclaw.mjs",
            shim_paths=tuple(
                prefix / name for name in ("openclaw", "openclaw.cmd", "openclaw.ps1")
            ),
        )
        self.install_prefix = prefix
        try:
            backup_mode = UpgradeBackupMode.MANAGED_STATE
            self._uninstaller_current_for_upgrade = self._uninstaller_install_is_current()
            selected_managed_paths = managed_state_paths(
                include_uninstaller=not self._uninstaller_current_for_upgrade
            )
            transaction = OpenClawUpgradeTransaction.create(
                microclaw_root=DEFAULT_DESKTOP_DIR,
                state_dir=Path.home() / ".openclaw",
                target_version=OPENCLAW_TARGET_VERSION,
                installation=source,
                backup_mode=backup_mode,
                managed_paths=selected_managed_paths,
            )
            self._openclaw_transaction = transaction
            transaction.progress_callback = self.progress_callback
            if not self._gateway_is_stopped_for_upgrade():
                transaction.close()
                self._openclaw_transaction = None
                return False
            self.log.info(
                "Backing up MicroClaw-managed files only; OpenClaw owns core updates and migrations."
            )
            transaction.backup()
            self._invalidate_committed_install_manifest()
            return True
        except Exception as error:
            self.log.debug(traceback.format_exc())
            self.log.error(f"Could not prepare OpenClaw upgrade backup: {error}")
            transaction = self._openclaw_transaction
            if transaction is not None and self._rollback_openclaw_transaction(transaction):
                self._openclaw_transaction = None
            return False

    def _bundled_runtime_path(self) -> Path:
        return (
            Path(os.environ.get("APPDATA", str(Path.home() / "AppData" / "Roaming")))
            / "microclaw"
            / "runtime"
            / "openclaw"
        )

    def _bundled_transaction_paths(self):
        runtime = self._bundled_runtime_path()
        return DEFAULT_DESKTOP_DIR, runtime, Path.home() / ".openclaw", runtime.parent.parent

    def _recover_bundled_upgrade(self) -> bool:
        try:
            if not self._package_upgrade_is_idle():
                return False
            previous = BundledUpgrade.load(*self._bundled_transaction_paths())
            if previous and previous.data["phase"] not in TERMINAL_PHASES:
                self.log.step("Recovering the interrupted bundled runtime upgrade…")
                previous.rollback()
            elif previous and previous.data["phase"] == "committed":
                for failure in previous.cleanup_program_backups():
                    self.log.warn(f"Previous program cleanup is still pending: {failure}")
            if not self.recover_interrupted_openclaw_upgrade():
                return False
            if PackageManagerUpgrade.pending(DEFAULT_DESKTOP_DIR) is not None:
                raise ValueError(
                    "An older npm upgrade needs recovery with its original installer first"
                )
            installation = self._detect_openclaw_installation()
            return installation is None or self._allow_openclaw_update(installation)
        except Exception as error:
            self.log.error(f"Cannot prepare bundled upgrade: {error}")
            return False

    def prepare_bundled_assets(self) -> bool:
        if self._bundled_upgrade is not None:
            for name in ("setup-dependencies.ps1", "node-runtime.ps1", "skills"):
                if not any(
                    o["kind"] == "desktop" and o["name"] == name
                    for o in self._bundled_upgrade.data["operations"]
                ):
                    self._bundled_upgrade.replace("desktop", name, None)
        return True

    def _fresh_bundled_snapshot(self, transaction: BundledUpgrade):
        # A fresh profile has no database to migrate. Preserve any desktop settings
        # and empty/default state paths without pretending raw SQLite is a snapshot.
        state = transaction.state
        if (state / "openclaw.json").exists() or any(state.glob("**/*.sqlite")):
            raise ValueError("Existing OpenClaw data has no identifiable source runtime for backup")
        protected = [
            state / name
            for name in (
                "openclaw.json",
                ".env",
                "skills",
                "skill_catalog.json",
                "managed_skill_catalog.json",
                "skills_snapshot.json",
                "skills_snapshot.sig",
                "skills_signing_key.pem",
                "skills_signing_key.pub",
                "microclaw-search-setup.json",
            )
        ]
        protected.extend(transaction.user_data / name for name in ("settings.json", "config.json"))
        entries = []
        directories = []
        for root in protected:
            plain_path(root)
            if root.is_dir():
                directories.append(str(root))
                for child in root.rglob("*"):
                    plain_path(child)
                    if child.is_file():
                        entries.append(
                            {"sourcePath": str(child), "stagedPath": str(child), "kind": "state"}
                        )
            elif root.is_file():
                entries.append({"sourcePath": str(root), "stagedPath": str(root), "kind": "state"})
        plan = transaction.backup_dir / "fresh-plan.json"
        plan.write_text(
            json.dumps(
                {
                    "scope": BACKUP_SCOPE,
                    "verifiedSqlite": True,
                    "sourceVersion": None,
                    "stateDir": str(state),
                    "desktopDir": str(transaction.user_data),
                    "workspaceDirs": [],
                    "directories": directories,
                    "protectedRoots": list(map(str, protected)),
                    "entries": entries,
                }
            ),
            encoding="utf-8",
        )
        create_lightweight_archive(
            plan,
            transaction.archive,
            state_dir=state,
            desktop_dir=transaction.user_data,
            source_version=None,
            progress=self.log.info,
        )
        transaction.save(
            "backing-up", archiveSha256=transaction.archive_digest(), backupScope=BACKUP_SCOPE
        )

    def _begin_bundled_upgrade(self) -> bool:
        try:
            if not self._package_upgrade_is_idle():
                return False
            source = self._detect_openclaw_installation()
            if source and not self._allow_openclaw_update(source):
                return False
            transaction = BundledUpgrade.create(
                *self._bundled_transaction_paths(),
                source_version=source.version
                if source and (Path.home() / ".openclaw" / "openclaw.json").exists()
                else None,
                target_version=OPENCLAW_TARGET_VERSION,
            )
            self._bundled_upgrade = transaction
            if source and (transaction.state / "openclaw.json").exists():
                bundled_node = DEFAULT_DESKTOP_DIR / "resources" / "node.exe"
                node = str(
                    bundled_node if bundled_node.is_file() else self._resolve_validation_node()
                )
                env = self._get_env()
                env.update(self._load_openclaw_state_env(transaction.state))
                for key, expected in (
                    ("OPENCLAW_STATE_DIR", transaction.state),
                    ("OPENCLAW_CONFIG_PATH", transaction.state / "openclaw.json"),
                    ("OPENCLAW_HOME", Path.home()),
                ):
                    if env.get(key) and Path(env[key]).resolve() != expected.resolve():
                        raise ValueError(f"Custom {key} requires explicit upgrade review")
                    env[key] = str(expected)
                env.update(
                    OPENCLAW_SERVICE_REPAIR_POLICY="external",
                    OPENCLAW_SUPERVISOR_MODE="external",
                    OPENCLAW_NO_AUTO_UPDATE="1",
                    NODE_DISABLE_COMPILE_CACHE="1",
                )
                for key in list(env):
                    if key.upper() in {
                        "VITEST",
                        "VITEST_WORKER_ID",
                        "NODE_OPTIONS",
                        "NODE_COMPILE_CACHE",
                    }:
                        env.pop(key)
                self._create_lightweight_upgrade_backup(transaction, source, node, env)
            else:
                self._fresh_bundled_snapshot(transaction)
            transaction.ready()
            # The helper and later configuration/asset steps can write user state.
            transaction.touch_data()
            if source and (transaction.state / "openclaw.json").exists():
                outcome = self._run_weixin_native_migration(
                    transaction, source, node, env, "prepare"
                )
                transaction.save(
                    "installing",
                    weixinNativeMigration=True,
                    weixinDoctorRequired=outcome.get("requiresDoctor") is True,
                )
            self._invalidate_committed_install_manifest()
            return True
        except Exception as error:
            self.log.error(f"Could not create bundled upgrade recovery point: {error}")
            return False

    def _validate_bundled_upgrade(self) -> bool:
        transaction = self._bundled_upgrade
        try:
            if transaction is None or self._desktop_runtime_root != transaction.runtime:
                raise ValueError("No prepared bundled runtime is bound to this installation")
            installed = self._openclaw_installation_at_prefix(transaction.runtime)
            if installed is None or installed.version != OPENCLAW_TARGET_VERSION:
                raise ValueError("The prepared bundled OpenClaw version is incorrect")
            if not self._gateway_is_stopped_for_upgrade():
                return False
            transaction.save("validating", validated=False)
            # Cross-version legacy keys must be migrated before the target's
            # strict config validator can accept them. A recovery point already
            # exists in this transaction. Same-version repairs also need Doctor
            # when legacy WeChat authorizations still await native migration.
            command = self._find_openclaw_cmd()
            env = self._get_env()
            env.update(self._load_openclaw_state_env(transaction.state))
            env.update(
                OPENCLAW_STATE_DIR=str(transaction.state),
                OPENCLAW_CONFIG_PATH=str(transaction.state / "openclaw.json"),
                OPENCLAW_HOME=str(Path.home()),
                OPENCLAW_NO_AUTO_UPDATE="1",
                OPENCLAW_NO_RESPAWN="1",
                NODE_DISABLE_COMPILE_CACHE="1",
            )
            env.pop("NODE_COMPILE_CACHE", None)
            env.pop("NODE_OPTIONS", None)
            if (
                transaction.data["sourceVersion"]
                and transaction.data["sourceVersion"] != OPENCLAW_TARGET_VERSION
            ) or transaction.data.get("weixinDoctorRequired"):
                self._validate_bundled_migration(transaction, installed, env)
            if not self._weixin_payload_matches(
                DEFAULT_DESKTOP_DIR / "resources" / "openclaw-weixin",
                transaction.state / "extensions" / "openclaw-weixin",
            ):
                raise ValueError(
                    "The prepared native-state WeChat payload changed during migration"
                )
            if not self._bundled_plugins_match(
                DEFAULT_DESKTOP_DIR / "resources",
                transaction.state,
            ):
                raise ValueError("The prepared bundled plugins changed during migration")
            self._verify_no_stale_bundled_plugin_load_paths(
                DEFAULT_DESKTOP_DIR / "resources",
                transaction.state,
            )
            if transaction.data.get("weixinNativeMigration"):
                verified = self._run_weixin_native_migration(
                    transaction,
                    installed,
                    str(DEFAULT_DESKTOP_DIR / "resources" / "node.exe"),
                    env,
                    "verify",
                )
                if verified.get("verified") is not True:
                    raise ValueError("The native WeChat migration was not verified")
            checked = self._run(
                command + ["config", "validate"],
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
            if checked.returncode != 0:
                raise ValueError("The bundled runtime rejected the installed configuration")
            transaction.save("validating", validated=True)
            self.log.success(
                "Bundled runtime and configuration verified; no global core npm install was required"
            )
            return True
        except Exception as error:
            self.log.error(f"Bundled upgrade validation failed: {error}")
            return False

    def _run_weixin_native_migration(self, transaction, installation, node, environment, mode):
        outcome = self._run_package_upgrade_phase(
            "Preparing native WeChat account registration"
            if mode == "prepare"
            else "Verifying native WeChat authorizations",
            [
                node,
                str(Path(__file__).parent / "assets" / "weixin-native-migration.mjs"),
                mode,
                "--package",
                str(installation.package_dir),
                "--state",
                str(transaction.state),
                "--receipt",
                str(transaction.backup_dir / "weixin-native-migration.json"),
            ],
            transaction.prefix,
            environment,
            json_output=True,
        )
        if outcome.get("contract") != "microclaw.weixin-native-migration.v1":
            raise ValueError("Unexpected native WeChat migration result")
        return outcome

    @staticmethod
    def _read_plugin_manifest_id(directory: Path) -> str | None:
        manifest_path = directory / "openclaw.plugin.json"
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        plugin_id = manifest.get("id") if isinstance(manifest, dict) else None
        if isinstance(plugin_id, str) and plugin_id.strip():
            return plugin_id.strip()
        return None

    @classmethod
    def _prepare_migration_validation_config(
        cls,
        raw_config: dict,
        state_dir: Path,
        port: int,
    ) -> dict:
        config = json.loads(json.dumps(raw_config))
        config["cron"] = {**config.get("cron", {}), "enabled": False}
        config["hooks"] = {**config.get("hooks", {}), "enabled": False}
        # 11.13 migrates heartbeat configuration into automations. Cron is already
        # disabled above; reintroducing the retired key would reject startup.
        config["channels"] = {}
        config.setdefault("gateway", {}).update(port=port, bind="loopback", mode="local")

        # Isolate user-installed third-party plugins during this temporary
        # core-migration readiness check so outdated plugins cannot block upgrades.
        deny_ids: set[str] = set()
        strip_ids: set[str] = set()
        extensions_dir = state_dir / "extensions"
        if extensions_dir.is_dir():
            for entry in sorted(extensions_dir.iterdir(), key=lambda p: p.name):
                if entry.name in _VALIDATION_MANAGED_EXTENSION_IDS:
                    continue
                if not (entry.is_dir() or entry.is_symlink()):
                    continue
                manifest_id = cls._read_plugin_manifest_id(entry)
                if manifest_id in _VALIDATION_MANAGED_EXTENSION_IDS:
                    continue
                if manifest_id:
                    deny_ids.add(manifest_id)
                    strip_ids.add(manifest_id)
                else:
                    deny_ids.add(entry.name)
                strip_ids.add(entry.name)

        plugins = config.get("plugins")
        plugins_mutated = False
        if isinstance(plugins, dict):
            plugins = dict(plugins)
            load_cfg = plugins.get("load")
            if isinstance(load_cfg, dict) and isinstance(load_cfg.get("paths"), list):
                bundled_root = (state_dir / "bundled-plugins").resolve()
                kept_paths = []
                for raw_path in load_cfg["paths"]:
                    if not isinstance(raw_path, str):
                        continue
                    try:
                        candidate = Path(raw_path).resolve()
                        is_bundled = candidate != bundled_root and candidate.is_relative_to(
                            bundled_root
                        )
                    except (OSError, ValueError):
                        is_bundled = False
                    if is_bundled:
                        kept_paths.append(raw_path)
                    else:
                        plugins_mutated = True
                        manifest_id = cls._read_plugin_manifest_id(Path(raw_path))
                        if manifest_id and manifest_id not in _VALIDATION_MANAGED_EXTENSION_IDS:
                            deny_ids.add(manifest_id)
                            strip_ids.add(manifest_id)
                if plugins_mutated:
                    plugins["load"] = {**load_cfg, "paths": kept_paths}
        else:
            plugins = {}

        if deny_ids or strip_ids:
            plugins_mutated = True
            existing_deny = plugins.get("deny") if isinstance(plugins.get("deny"), list) else []
            deny_list = list(existing_deny)
            for plugin_id in sorted(deny_ids):
                if plugin_id not in deny_list:
                    deny_list.append(plugin_id)
            plugins["deny"] = deny_list
            if isinstance(plugins.get("entries"), dict):
                plugins["entries"] = {
                    key: value for key, value in plugins["entries"].items() if key not in strip_ids
                }
            if isinstance(plugins.get("allow"), list):
                plugins["allow"] = [item for item in plugins["allow"] if item not in strip_ids]
            if isinstance(plugins.get("slots"), dict):
                slots = dict(plugins["slots"])
                for slot_key in ("memory", "contextEngine"):
                    if slots.get(slot_key) in strip_ids:
                        slots.pop(slot_key, None)
                plugins["slots"] = slots

        if plugins_mutated:
            config["plugins"] = plugins
        return config

    def _validate_bundled_migration(self, transaction, installed, environment):
        migration_env = {
            **environment,
            "OPENCLAW_SERVICE_REPAIR_POLICY": "external",
            "OPENCLAW_SUPERVISOR_MODE": "external",
            "OPENCLAW_SKIP_CRON": "1",
            "OPENCLAW_SKIP_CHANNELS": "1",
            "OPENCLAW_DISABLE_BONJOUR": "1",
        }
        self.log.step(
            f"Migrating saved OpenClaw data {transaction.data['sourceVersion']} -> {OPENCLAW_TARGET_VERSION}…"
        )
        try:
            migration = self._run_official_update(
                [
                    str(DEFAULT_DESKTOP_DIR / "resources" / "node.exe"),
                    str(installed.entry_path),
                    "doctor",
                    "--fix",
                    "--non-interactive",
                ],
                env=migration_env,
                cwd=str(installed.package_dir),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=300,
            )
        except subprocess.TimeoutExpired as error:
            parts = [
                part.decode("utf-8", errors="replace") if isinstance(part, bytes) else part or ""
                for part in (error.stdout, error.stderr)
            ]
            (transaction.backup_dir / "migration-doctor.log").write_text(
                "\n".join(parts), encoding="utf-8"
            )
            raise RuntimeError(
                "Target data migration timed out; its partial log and recovery point were retained"
            ) from error
        (transaction.backup_dir / "migration-doctor.log").write_text(
            (migration.stdout or "") + "\n" + (migration.stderr or ""), encoding="utf-8"
        )
        if migration.returncode != 0:
            raise RuntimeError(
                "The target OpenClaw data migration did not complete; recovery is retained"
            )
        # Exercise the target runtime's normal startup migrations with scheduled
        # jobs, channels, hooks, heartbeat and unmanaged plugins isolated for
        # this temporary check.
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        config = self._prepare_migration_validation_config(
            json.loads((transaction.state / "openclaw.json").read_text(encoding="utf-8")),
            transaction.state,
            port,
        )
        temporary = transaction.backup_dir / "validation-config.json"
        temporary.write_text(json.dumps(config), encoding="utf-8")
        env = {
            **environment,
            "OPENCLAW_CONFIG_PATH": str(temporary),
            "OPENCLAW_SKIP_CRON": "1",
            "OPENCLAW_SKIP_CHANNELS": "1",
            "OPENCLAW_DISABLE_BONJOUR": "1",
            "OPENCLAW_GATEWAY_HOST_LIFELINE": "stdin",
            "OPENCLAW_SERVICE_REPAIR_POLICY": "external",
            "OPENCLAW_SUPERVISOR_MODE": "external",
        }
        child = None
        job = None
        try:
            with (transaction.backup_dir / "migration-validation.log").open(
                "w", encoding="utf-8"
            ) as output:
                child = subprocess.Popen(
                    [
                        str(DEFAULT_DESKTOP_DIR / "resources" / "node.exe"),
                        str(Path(__file__).parent / "assets" / "bundled-migration-host.mjs"),
                        str(installed.entry_path),
                        str(port),
                    ],
                    env=env,
                    cwd=str(installed.package_dir),
                    stdin=subprocess.PIPE,
                    stdout=output,
                    stderr=output,
                    creationflags=_CREATE_NO_WINDOW | _CREATE_SUSPENDED,
                )
                job = self._create_process_lifetime_job(child)
                job.resume(child)
                deadline = time.monotonic() + 300
                while child.poll() is None and time.monotonic() < deadline:
                    try:
                        with urllib.request.urlopen(
                            f"http://127.0.0.1:{port}/readyz", timeout=2
                        ) as response:
                            if response.status == 200:
                                owner = self._find_listening_pid(port)
                                processes = self._process_snapshot()
                                seen = set()
                                while owner and owner != child.pid and owner not in seen:
                                    seen.add(owner)
                                    process = processes.get(owner)
                                    owner = process.parent_pid if process else None
                                if owner != child.pid:
                                    raise RuntimeError(
                                        "Validation listener is not owned by this upgrade"
                                    )
                                break
                    except (OSError, urllib.error.URLError):
                        pass
                    time.sleep(0.5)
                else:
                    raise RuntimeError(
                        "Target OpenClaw migration/readiness validation did not complete"
                    )
                # HTTP readiness alone is not proof that Agent data admission has
                # finished. Read each configured agent's history through the
                # official client; do not log its private response content.
                agent_ids = list(config.get("agents", {}).get("entries", {})) or ["main"]
                for agent_id in agent_ids:
                    history_deadline = time.monotonic() + 180
                    while True:
                        result = self._run(
                            [
                                str(DEFAULT_DESKTOP_DIR / "resources" / "node.exe"),
                                str(installed.entry_path),
                                "gateway",
                                "call",
                                "chat.history",
                                "--json",
                                "--params",
                                json.dumps({"sessionKey": f"agent:{agent_id}:main", "limit": 1}),
                            ],
                            env=env,
                            cwd=str(installed.package_dir),
                            stdin=subprocess.DEVNULL,
                            capture_output=True,
                            text=True,
                            encoding="utf-8",
                            errors="replace",
                            timeout=120,
                        )
                        if result.returncode == 0:
                            break
                        detail = (result.stdout or "") + "\n" + (result.stderr or "")
                        if time.monotonic() >= history_deadline or not re.search(
                            "has not completed startup inspection|until background inspection|gateway starting",
                            detail,
                            re.I,
                        ):
                            raise RuntimeError(
                                "Target OpenClaw did not admit existing agent history after migration"
                            )
                        time.sleep(1)
                child.stdin.close()
                child.wait(timeout=45)
                if child.returncode != 0:
                    raise RuntimeError("Target OpenClaw did not shut down cleanly after validation")
        finally:
            if job is not None:
                self._terminate_process_tree(child, job)
            elif child is not None and child.poll() is None:
                child.kill()
                child.wait(timeout=5)
            temporary.unlink(missing_ok=True)

    def prepare_openclaw_update(self) -> bool:
        """Stop before core changes and recover transactions from older installers."""
        if self.use_bundled_runtime:
            return self._recover_bundled_upgrade()
        if not self._gateway_is_stopped_for_upgrade():
            return False
        if not self.recover_interrupted_openclaw_upgrade():
            return False
        try:
            pending = PackageManagerUpgrade.pending(DEFAULT_DESKTOP_DIR)
        except (OSError, ValueError) as error:
            self.log.error(f"Cannot inspect OpenClaw package upgrade recovery: {error}")
            return False
        if pending is not None and pending.data["targetVersion"] != OPENCLAW_TARGET_VERSION:
            self.log.error(
                f"Pending package upgrade requires the {pending.data['targetVersion']} installer; "
                "its backup and recovery record are unchanged."
            )
            return False
        installation = self._detect_openclaw_installation()
        self._openclaw_upgrade_required = (
            pending is not None
            or installation is None
            or installation.version != OPENCLAW_TARGET_VERSION
        )
        if installation is not None:
            self.install_prefix = installation.prefix
            if not self._allow_openclaw_update(installation):
                return False
        return True

    def _allow_openclaw_update(self, installation: OpenClawInstallation) -> bool:
        version_pattern = r"[0-9]{4}\.[0-9]+\.[0-9]+"
        if re.fullmatch(version_pattern, installation.version) is None:
            self.log.error(
                f"Cannot safely compare installed OpenClaw version: {installation.version}"
            )
            return False
        installed = tuple(map(int, installation.version.split(".")))
        target = tuple(map(int, OPENCLAW_TARGET_VERSION.split(".")))
        if installed > target:
            self.log.error(
                f"OpenClaw {installation.version} is newer than {OPENCLAW_TARGET_VERSION}; "
                "refusing an automatic downgrade. Use the newer installer."
            )
            return False
        return True

    def update_openclaw_windows(self, installation: OpenClawInstallation) -> bool:
        """Replace the pinned package after backup without running Doctor."""
        if not self._allow_openclaw_update(installation):
            return False
        self.install_prefix = installation.prefix
        if installation.version == OPENCLAW_TARGET_VERSION:
            self.log.info("OpenClaw version unchanged; skipping core update.")
            return True
        return self._upgrade_openclaw_with_package_manager(installation)

    def _package_upgrade_is_idle(self) -> bool:
        if not self._gateway_is_stopped_for_upgrade():
            return False
        processes = self._process_snapshot()
        if os.getpid() not in processes:
            self.log.error("Cannot verify that previous OpenClaw/npm processes have exited")
            return False
        for pid, process in processes.items():
            if process.name.lower() not in {"node", "node.exe"}:
                continue
            command = process.command_line.lower()
            if (
                not command
                or "openclaw" in command
                or (
                    "npm-cli.js" in command
                    and re.search(r"\b(install|update|uninstall|ci)\b", command)
                )
            ):
                self.log.error(
                    f"OpenClaw/npm process {pid} is still active. Close it before retrying; "
                    "its recovery artifacts will not be removed."
                )
                return False
        return True

    def _run_package_upgrade_phase(
        self,
        label: str,
        command: list[str],
        prefix: Path,
        env: dict[str, str],
        *,
        json_output: bool = False,
    ) -> dict:
        self.log.step(label)
        started = time.monotonic()
        success = False
        try:
            result = self._run_official_update(
                command,
                cwd=str(prefix),
                env=env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=900,
            )
            if result.returncode != 0:
                # Preserve the complete diagnostic/cause chain in the installer
                # log before keeping only a short tail in the propagated error.
                self.log.error(f"{label}: process exited with code {result.returncode}")
                if result.stderr and result.stderr.strip():
                    self.log.error(result.stderr.strip())
                elif result.stdout and result.stdout.strip():
                    self.log.error(result.stdout.strip())
                raise RuntimeError(f"{label}: {(result.stderr or result.stdout or '')[-3000:]}")
            if result.stderr and result.stderr.strip():
                self.log.info(result.stderr.strip())
            if json_output:
                outcome = json.loads(result.stdout)
                if not isinstance(outcome, dict):
                    raise ValueError(f"{label} did not return a JSON object")
            else:
                if result.stdout and result.stdout.strip():
                    self.log.info(result.stdout.strip())
                outcome = {}
            success = True
            return outcome
        finally:
            self.log.info(
                f"Package upgrade timing: {label} [{'success' if success else 'failed'}] "
                f"{time.monotonic() - started:.2f}s"
            )

    def _create_lightweight_upgrade_backup(
        self,
        upgrade: PackageManagerUpgrade | BundledUpgrade,
        installation: OpenClawInstallation,
        node: str,
        env: dict[str, str],
    ) -> None:
        state_dir = Path.home() / ".openclaw"
        desktop_dir = Path(os.environ["APPDATA"]) / "microclaw"
        label = "Backing up whitelisted configuration, databases, credentials and workspaces"
        self.log.step(label)
        self.log.info(
            "Lightweight backup only: models, browser profiles, old installers and runtime "
            "caches are not archived or deleted. No full-archive fallback is performed."
        )
        started = time.monotonic()
        success = False
        try:
            with tempfile.TemporaryDirectory(
                prefix="lightweight-", dir=upgrade.backup_dir
            ) as scratch:
                plan = Path(scratch) / "plan.json"
                outcome = self._run_package_upgrade_phase(
                    "Creating verified SQLite snapshots for the lightweight backup",
                    [
                        node,
                        str(Path(__file__).parent / "assets" / "upgrade-backup.mjs"),
                        "backup",
                        "--package",
                        str(installation.package_dir),
                        "--output",
                        str(plan),
                        "--desktop",
                        str(desktop_dir),
                    ],
                    upgrade.prefix,
                    env,
                    json_output=True,
                )
                if (
                    outcome.get("scope") != BACKUP_SCOPE
                    or outcome.get("verifiedSqlite") is not True
                    or Path(outcome.get("stateDir", "")).resolve() != state_dir.resolve()
                    or Path(outcome.get("planPath", "")).resolve() != plan.resolve()
                ):
                    raise ValueError("Lightweight snapshot did not verify the required state plan")
                create_lightweight_archive(
                    plan,
                    upgrade.archive,
                    state_dir=state_dir,
                    desktop_dir=desktop_dir,
                    source_version=installation.version,
                    progress=self.log.info,
                )
            upgrade.save(
                "backed-up", archiveSha256=upgrade.archive_digest(), backupScope=BACKUP_SCOPE
            )
            success = True
        finally:
            self.log.info(
                f"Package upgrade timing: {label} [{'success' if success else 'failed'}] "
                f"{time.monotonic() - started:.2f}s"
            )

    def _upgrade_openclaw_with_package_manager(
        self,
        installation: OpenClawInstallation | None,
    ) -> bool:
        upgrade = None
        try:
            with package_upgrade_lock(DEFAULT_DESKTOP_DIR):
                upgrade = PackageManagerUpgrade.pending(DEFAULT_DESKTOP_DIR)
                if upgrade and upgrade.data["targetVersion"] != OPENCLAW_TARGET_VERSION:
                    raise ValueError(
                        "This pending package upgrade requires the "
                        f"{upgrade.data['targetVersion']} installer"
                    )
                if not self._package_upgrade_is_idle():
                    return False
                if installation is None and upgrade is None:
                    raise ValueError("No OpenClaw installation or package recovery record")
                prefix = upgrade.prefix if upgrade else installation.prefix
                if installation:
                    if not self._allow_openclaw_update(installation):
                        return False
                    if upgrade and (
                        installation.prefix != prefix
                        or installation.version
                        not in {upgrade.data["sourceVersion"], OPENCLAW_TARGET_VERSION}
                    ):
                        raise ValueError(
                            "Installed OpenClaw does not match the package recovery record"
                        )
                self.install_prefix = prefix
                state_dir = Path.home() / ".openclaw"
                env = self._get_env()
                env.update(self._load_openclaw_state_env(state_dir))
                for variable, expected in (
                    ("OPENCLAW_STATE_DIR", state_dir),
                    ("OPENCLAW_CONFIG_PATH", state_dir / "openclaw.json"),
                    ("OPENCLAW_HOME", Path.home()),
                ):
                    values = [value for key, value in env.items() if key.upper() == variable]
                    if any(
                        value and Path(value).expanduser().resolve() != expected.resolve()
                        for value in values
                    ):
                        raise ValueError(
                            f"Custom {variable} requires a manual upgrade; no state was replaced"
                        )
                registries = self._npm_registry_attempts()
                registry = registries[0]
                env = self._npm_registry_env(registry, env)
                env = {
                    key: value
                    for key, value in env.items()
                    if key.upper()
                    not in {
                        "NPM_CONFIG_PREFIX",
                        "OPENCLAW_STATE_DIR",
                        "OPENCLAW_CONFIG_PATH",
                        "OPENCLAW_HOME",
                        "OPENCLAW_SERVICE_REPAIR_POLICY",
                    }
                }
                env.update(
                    npm_config_prefix=str(prefix),
                    OPENCLAW_STATE_DIR=str(state_dir),
                    OPENCLAW_CONFIG_PATH=str(state_dir / "openclaw.json"),
                    OPENCLAW_HOME=str(Path.home()),
                    OPENCLAW_SERVICE_REPAIR_POLICY="external",
                    NODE_LLAMA_CPP_SKIP_DOWNLOAD="true",
                )
                node = str(self._resolve_validation_node())
                npm = self._get_npm_path()
                if not npm:
                    raise FileNotFoundError("npm not found for the package-manager upgrade")
                if not upgrade or not upgrade.data.get("archiveSha256"):
                    if not installation or installation.version == OPENCLAW_TARGET_VERSION:
                        raise ValueError(
                            "No verified pre-upgrade state backup; refusing replacement"
                        )
                    metadata = json.loads(
                        (installation.package_dir / "package.json").read_text(encoding="utf-8")
                    )
                    if (
                        metadata.get("name") != "openclaw"
                        or metadata.get("version") != installation.version
                    ):
                        raise ValueError("Unexpected source package identity")
                    upgrade = PackageManagerUpgrade.create(
                        DEFAULT_DESKTOP_DIR,
                        prefix,
                        source_version=installation.version,
                        target_version=OPENCLAW_TARGET_VERSION,
                    )
                    self.log.info(
                        f"Upgrading OpenClaw {installation.version} -> {OPENCLAW_TARGET_VERSION} "
                        "with npm after a verified data backup; no old runtime snapshot is taken."
                    )
                    self._create_lightweight_upgrade_backup(upgrade, installation, node, env)
                upgrade.verify_archive()
                self.log.info(f"SHA-256 verified pre-upgrade data backup: {upgrade.archive}")
                if not self._package_upgrade_is_idle():
                    return False
                if not upgrade.data["packageReady"] or not installation:
                    upgrade.save("package-installing", packageReady=False)
                    self._run_package_upgrade_phase(
                        f"Replacing OpenClaw runtime with npm ({OPENCLAW_TARGET_VERSION})",
                        [
                            npm,
                            "install",
                            "-g",
                            f"openclaw@{OPENCLAW_TARGET_VERSION}",
                            "--allow-scripts=openclaw",
                            "--prefix",
                            str(prefix),
                            "--registry",
                            registry,
                            "--replace-registry-host",
                            "npmjs",
                            "--loglevel",
                            "info",
                            "--no-progress",
                        ],
                        prefix,
                        env,
                    )
                    installation = self._openclaw_installation_at_prefix(prefix)
                    if not installation or installation.version != OPENCLAW_TARGET_VERSION:
                        raise ValueError(
                            "npm did not install the exact OpenClaw target at its old prefix"
                        )
                    upgrade.save("package-installed", packageReady=True)
                if installation.version != OPENCLAW_TARGET_VERSION:
                    raise ValueError(
                        f"The replacement runtime is not OpenClaw {OPENCLAW_TARGET_VERSION}"
                    )
                if not self._package_upgrade_is_idle():
                    return False
                upgrade.save("verifying")
                if (
                    not self._validate_installed_version()
                    or not self._gateway_is_stopped_for_upgrade()
                ):
                    raise RuntimeError("OpenClaw verification failed after package replacement")
                upgrade.save("complete")
                self._successful_npm_registry = registry
                self.log.success(f"OpenClaw {OPENCLAW_TARGET_VERSION} npm upgrade completed")
                return True
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            self.log.error(f"OpenClaw package-manager upgrade failed: {error}")
            if upgrade is not None:
                self.log.error(
                    f"Keep backup/recovery artifacts at {upgrade.backup_dir}. "
                    "Gateway will not start and older data will not be restored automatically. "
                    "Retry this installer to resume the upgrade."
                )
            return False

    def _run_official_update(self, command: list[str], **kwargs) -> subprocess.CompletedProcess:
        timeout = kwargs.pop("timeout")
        kwargs.pop("capture_output")
        process = None
        job = None
        try:
            process = subprocess.Popen(
                command,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=_CREATE_NO_WINDOW | _CREATE_SUSPENDED,
                **kwargs,
            )
            job = self._create_process_lifetime_job(process)
            job.resume(process)
            stdout, stderr = process.communicate(timeout=timeout)
            return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
        except subprocess.TimeoutExpired:
            if process is not None:
                self._terminate_process_tree(process, job)
                job = None
            raise
        finally:
            if job is not None:
                job.close()

    def ensure_execution_policy(self) -> bool:
        """Set PowerShell ExecutionPolicy to RemoteSigned for current user.

        Without this, npm.ps1 / npx.ps1 scripts cannot execute on fresh
        Windows installs where the default policy is Restricted.
        """
        self.log.step("Checking PowerShell execution policy…")
        try:
            r = self._run(
                ["powershell", "-NoProfile", "-Command", "Get-ExecutionPolicy -Scope CurrentUser"],
                capture_output=True,
                text=True,
                timeout=10,
            )
            policy = r.stdout.strip()
            if policy in ("RemoteSigned", "Unrestricted", "Bypass"):
                self.log.info(f"ExecutionPolicy already OK: {policy}")
                return True
        except Exception:
            pass

        try:
            self._run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force",
                ],
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.log.success("ExecutionPolicy set to RemoteSigned")
            return True
        except Exception as e:
            self.log.warn(f"Could not set ExecutionPolicy: {e}")
            return False

    def install_openclaw_windows(self) -> bool:
        """Install openclaw via npm on Windows."""
        installation = self._detect_openclaw_installation()
        try:
            pending = PackageManagerUpgrade.pending(DEFAULT_DESKTOP_DIR)
        except (OSError, ValueError) as error:
            self.log.error(f"Cannot inspect OpenClaw package upgrade recovery: {error}")
            return False
        if pending is not None:
            return self._upgrade_openclaw_with_package_manager(installation)
        if installation is not None:
            return self.update_openclaw_windows(installation)
        channel = self.cfg.get("openclaw.channel", "stable")
        tag = OPENCLAW_TARGET_VERSION if channel == "stable" else channel
        # Validate tag before passing to subprocess
        if not re.match(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$", tag):
            self.log.error(f"Invalid npm tag: {tag!r}")
            return False
        self.log.step(f"Installing OpenClaw on Windows (npm, tag={tag})…")

        npm = self._get_npm_path()
        if not npm:
            self.log.error("npm not found — install Node.js first")
            return False

        try:
            install_prefix = Path(
                getattr(self, "install_prefix", None) or self._choose_npm_install_prefix()
            )
            self.install_prefix = install_prefix
            self.log.info(f"  npm install prefix: {install_prefix}")
            if self._install_openclaw_with_registry_fallback(install_prefix):
                self._patch_pi_ai_usage_streaming()
                self.log.success(f"OpenClaw {tag} installed on Windows")
                return True
            return False
        except Exception as e:
            self.log.error(f"OpenClaw install failed: {e}")
            return False

    def _npm_registry_candidates(self) -> list[str]:
        fallback = self.cfg.get("npm.fallback_registries", [])
        if not isinstance(fallback, list):
            raise ValueError("npm.fallback_registries must be a list of explicitly allowed sources")
        candidates = [self._desired_npm_registry(), *fallback]
        registries: list[str] = []
        for registry in candidates:
            registry = normalize_npm_registry(registry)
            if registry.rstrip("/") not in {existing.rstrip("/") for existing in registries}:
                registries.append(registry)
        return registries

    def _npm_registry_attempts(self) -> list[str]:
        # Preserve deployment priority; do not probe or silently add public sources.
        return self._npm_registry_candidates()

    def _reachable_npm_registries(self, candidates: list[str], timeout: float = 5.0) -> list[str]:
        """Return registries that answer a quick ping, ordered fastest-first.

        A Python HTTPS probe is only a hint: npm may use different proxy or
        certificate settings, and not every registry implements /-/ping.
        Unconfirmed candidates must still be tried by npm itself.
        """
        import concurrent.futures as _cf

        def _measure(registry: str) -> tuple[str, float, str]:
            url = registry.rstrip("/") + "/-/ping"
            req = urllib.request.Request(url, headers={"User-Agent": "OpenClawDeployer/1.0"})
            start = time.monotonic()
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    resp.read(64)
                return registry, time.monotonic() - start, ""
            except urllib.error.HTTPError as error:
                return registry, time.monotonic() - start, f"HTTP {error.code}"
            except Exception as error:
                reason = type(error).__name__
                if isinstance(error, urllib.error.URLError):
                    reason += f"/{type(error.reason).__name__}"
                return registry, float("inf"), reason

        if not candidates:
            return []

        results: list[tuple[str, float]] = []
        pool = _cf.ThreadPoolExecutor(max_workers=len(candidates))
        try:
            futures = {pool.submit(_measure, registry): registry for registry in candidates}
            completed, pending = _cf.wait(futures, timeout=timeout + 1.0)
            for future in completed:
                registry, latency, reason = future.result()
                results.append((registry, latency))
                if reason:
                    self.log.debug(f"  npm registry probe {registry}: {reason}")
            for future in pending:
                self.log.debug(f"  npm registry probe {futures[future]}: deadline exceeded")
        finally:
            pool.shutdown(wait=False, cancel_futures=True)

        reachable = sorted((r for r in results if r[1] != float("inf")), key=lambda x: x[1])
        for registry, latency in reachable:
            self.log.debug(f"  npm registry {registry}: {int(latency * 1000)} ms")
        return [registry for registry, _ in reachable]

    def _install_openclaw_from_registry(
        self, install_prefix: Path, registry: str
    ) -> OpenClawInstallAttempt:
        npm = self._get_npm_path()
        if not npm:
            raise RuntimeError("npm not found — install Node.js first")
        channel = self.cfg.get("openclaw.channel", "stable")
        tag = OPENCLAW_TARGET_VERSION if channel == "stable" else channel
        env = self._npm_registry_env(registry)
        env["NODE_LLAMA_CPP_SKIP_DOWNLOAD"] = "true"
        proc = subprocess.Popen(
            [
                npm,
                "install",
                "-g",
                f"openclaw@{tag}",
                "--prefix",
                str(install_prefix),
                "--registry",
                registry,
                "--replace-registry-host",
                "npmjs",
                "--loglevel",
                "info",
                "--no-progress",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=env,
            creationflags=_CREATE_NO_WINDOW,
        )
        collected: list[str] = []
        if proc.stdout is not None:
            for line in proc.stdout:
                stripped = line.rstrip()
                if stripped:
                    collected.append(stripped)
                    self.log.info(f"  npm: {stripped}")
        proc.wait(timeout=900)
        installation = self._openclaw_installation_at_prefix(install_prefix)
        return OpenClawInstallAttempt(
            returncode=proc.returncode,
            output="\n".join(collected),
            installed_version=installation.version if installation else None,
        )

    def _install_openclaw_with_registry_fallback(self, install_prefix: Path) -> bool:
        channel = self.cfg.get("openclaw.channel", "stable")
        expected_version = OPENCLAW_TARGET_VERSION if channel == "stable" else None
        registries = self._npm_registry_attempts()
        for registry in registries:
            self.log.info(f"  npm registry attempt: {registry}")
            attempt = self._install_openclaw_from_registry(install_prefix, registry)
            installed = attempt.installed_version
            success = (
                installed == expected_version
                if expected_version is not None
                else attempt.returncode == 0 and installed is not None
            )
            if success:
                if attempt.returncode != 0:
                    self.log.warn(
                        f"npm exited with code {attempt.returncode} but the exact "
                        "OpenClaw package and entry were verified"
                    )
                self._successful_npm_registry = registry
                return True
            if not _RETRYABLE_NPM_REGISTRY_ERROR.search(attempt.output):
                self.log.error(
                    f"npm install failed (exit {attempt.returncode}) via {registry}:\n"
                    f"{attempt.output[-1500:]}"
                )
                return False
            self.log.warn(f"npm registry failure via {registry}; trying next registry")
        self.log.error("OpenClaw install failed through every configured npm registry")
        return False

    def migrate_openclaw_state(self) -> bool:
        """Apply the target runtime's supported config and state migrations."""
        command = self._find_openclaw_cmd()
        installation = self._detect_openclaw_installation()
        if command is None or installation is None:
            self.log.error("OpenClaw is unavailable for state migration")
            return False
        if not self._openclaw_upgrade_required:
            if installation.version != OPENCLAW_TARGET_VERSION:
                self.log.error("OpenClaw version changed during the desktop-only update")
                return False
            # Same-version transactions back up managed files, not the databases
            # that doctor can migrate. Leave state migration to runtime upgrades.
            self.log.info("OpenClaw version unchanged; skipping data migrations")
            return True

        state_dir = Path.home() / ".openclaw"
        env = self._get_env()
        env.update(self._load_openclaw_state_env(state_dir))
        env["OPENCLAW_STATE_DIR"] = str(state_dir)
        self.log.step("Migrating OpenClaw configuration and state…")
        try:
            env = self._with_state_owner_compatibility(env, installation)
            result = self._run(
                command + ["doctor", "--fix"],
                cwd=str(installation.package_dir),
                env=env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=300,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            self.log.error(f"OpenClaw migration failed: {error}")
            return False
        if result.returncode != 0:
            detail = (result.stderr or result.stdout or "").strip()
            self.log.error(f"OpenClaw migration failed: {detail[-1500:]}")
            return False
        self.log.success("OpenClaw configuration and state migrated")
        return True

    def _with_state_owner_compatibility(
        self, env: dict[str, str], installation: OpenClawInstallation
    ) -> dict[str, str]:
        if installation.version != "2026.10.3":
            return env
        preload = DEFAULT_DESKTOP_DIR / "resources" / "openclaw-state-owner-compat.mjs"
        if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
            preload = Path(sys._MEIPASS) / "deployer" / "assets" / "openclaw-state-owner-compat.mjs"
        if not preload.is_file():
            raise FileNotFoundError(
                f"OpenClaw state owner compatibility preload is missing: {preload}"
            )
        return {
            **env,
            "MICROCLAW_WINDOWS_STATE_OWNER_COMPAT": "1",
            "MICROCLAW_OPENCLAW_PACKAGE_DIR": str(installation.package_dir),
            "NODE_OPTIONS": (
                env.get("NODE_OPTIONS", "") + f' --import "{preload.as_uri()}"'
            ).strip(),
        }

    def _load_openclaw_state_env(self, state_dir: Path) -> dict[str, str]:
        values: dict[str, str] = {}
        env_path = state_dir / ".env"
        try:
            for raw_line in env_path.read_text(encoding="utf-8").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#"):
                    continue
                key, separator, value = line.partition("=")
                if separator and key.strip():
                    values[key.strip()] = value.strip()
        except FileNotFoundError:
            pass
        return values

    def _resolve_validation_node(self) -> Path:
        candidates = []
        if self._node_bin is not None:
            candidates.append(Path(self._node_bin) / "node.exe")
        candidates.append(self.node_dir / "node.exe")
        path_node = shutil.which("node")
        if path_node:
            candidates.append(Path(path_node))
        for candidate in candidates:
            if candidate.exists():
                return candidate
        raise FileNotFoundError("node.exe not found for OpenClaw validation")

    def _start_validation_gateway(
        self, expected_version: str | None = OPENCLAW_TARGET_VERSION
    ) -> subprocess.Popen:
        installation = self._detect_openclaw_installation()
        if installation is None or (
            expected_version is not None and installation.version != expected_version
        ):
            raise RuntimeError(f"Expected OpenClaw package is not installed: {expected_version}")
        node = self._resolve_validation_node()
        state_dir = Path.home() / ".openclaw"
        cache_dir = state_dir / "compile-cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        env = self._get_env()
        env.update(self._load_openclaw_state_env(state_dir))
        env.update(
            {
                "OPENCLAW_STATE_DIR": str(state_dir),
                "NODE_COMPILE_CACHE": str(cache_dir),
                "NODE_ENV": "production",
                "OPENCLAW_NO_RESPAWN": "1",
            }
        )
        env = self._with_state_owner_compatibility(env, installation)
        return subprocess.Popen(
            [
                str(node),
                str(installation.entry_path),
                "gateway",
                "run",
                "--port",
                str(self.cfg.get("gateway.port", 18789)),
                "--bind",
                "loopback",
                "--allow-unconfigured",
            ],
            cwd=str(installation.package_dir),
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=_CREATE_NO_WINDOW,
        )

    def _stop_validation_gateway(self, process: subprocess.Popen | None) -> None:
        if process is None or process.poll() is not None:
            return
        if platform.system() == "Windows" and process.pid:
            result = self._run(
                ["taskkill", "/pid", str(process.pid), "/T", "/F"],
                capture_output=True,
                text=True,
                timeout=15,
            )
            if result.returncode not in (0, 128):
                self.log.warn(
                    f"Could not stop validation Gateway process tree: "
                    f"{result.stderr.strip() or result.stdout.strip()}"
                )
        else:
            process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)

    def _validate_installed_version(self) -> bool:
        installation = self._detect_openclaw_installation()
        return bool(
            installation
            and installation.version == OPENCLAW_TARGET_VERSION
            and installation.entry_path.exists()
        )

    def _validate_gateway_health(self) -> bool:
        url = f"http://127.0.0.1:{self.cfg.get('gateway.port', 18789)}/health"
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            try:
                with urllib.request.urlopen(url, timeout=2) as response:
                    if response.status == 200:
                        return True
            except (OSError, urllib.error.URLError):
                time.sleep(0.5)
        return False

    def _run_openclaw_json(self, args: list[str]) -> object:
        command = self._find_openclaw_cmd()
        if command is None:
            raise RuntimeError("openclaw command not found")
        state_dir = Path.home() / ".openclaw"
        cache_dir = state_dir / "compile-cache"
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        env = self._get_env()
        env.update(self._load_openclaw_state_env(state_dir))
        env["OPENCLAW_STATE_DIR"] = str(state_dir)
        # Each `openclaw gateway call ...` spawns a fresh Node process that
        # boots the whole CLI before issuing the RPC. On freshly-provisioned
        # machines (cold V8 cache, antivirus scanning every newly written file)
        # that cold start alone can take 30-60s, so share the gateway's compile
        # cache and allow a generous, cold-start-tolerant timeout instead of the
        # old 30s ceiling that spuriously failed post-install validation.
        env.setdefault("NODE_COMPILE_CACHE", str(cache_dir))
        process: subprocess.Popen | None = None
        job: _WindowsKillOnCloseJob | None = None
        try:
            process = subprocess.Popen(
                command + args,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
                creationflags=_CREATE_NO_WINDOW | _CREATE_SUSPENDED,
            )
            job = self._create_process_lifetime_job(process)
            job.resume(process)
            stdout, stderr = process.communicate(timeout=_OPENCLAW_RPC_TIMEOUT)
        except subprocess.TimeoutExpired as error:
            if process is not None:
                self._terminate_process_tree(process, job)
                job = None
            raise RuntimeError(
                f"OpenClaw command timed out after {_OPENCLAW_RPC_TIMEOUT}s"
            ) from error
        finally:
            if job is not None:
                job.close()
        if process.returncode != 0:
            raise RuntimeError(stderr.strip() or stdout.strip())
        try:
            return json.loads(stdout)
        except json.JSONDecodeError as error:
            raise RuntimeError(f"OpenClaw returned invalid JSON for {' '.join(args)}") from error

    @staticmethod
    def _contains_enabled_weixin_plugin(value: object) -> bool:
        if isinstance(value, dict):
            identifier = value.get("id") or value.get("name")
            if identifier == "openclaw-weixin":
                status = str(value.get("status", "")).lower()
                return value.get("enabled", True) is not False and status not in {
                    "disabled",
                    "error",
                    "failed",
                }
            return any(
                WindowsSetup._contains_enabled_weixin_plugin(child) for child in value.values()
            )
        if isinstance(value, list):
            return any(WindowsSetup._contains_enabled_weixin_plugin(child) for child in value)
        return False

    @staticmethod
    def _weixin_plugin_from_inspection(payload: object) -> dict[str, object] | None:
        if not isinstance(payload, dict):
            return None
        plugin = payload.get("plugin")
        if isinstance(plugin, dict) and plugin.get("id") == "openclaw-weixin":
            return plugin
        return None

    @staticmethod
    def _bundled_weixin_version(plugin_dir: Path) -> str | None:
        try:
            package = json.loads((plugin_dir / "package.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        version = package.get("version") if isinstance(package, dict) else None
        return version if isinstance(version, str) and version else None

    def _weixin_registration_matches(
        self,
        payload: object,
        installed_dir: Path,
        plugin_dir: Path,
    ) -> bool:
        plugin = self._weixin_plugin_from_inspection(payload)
        if plugin is None or not isinstance(payload, dict):
            return False
        install = payload.get("install")
        version = self._bundled_weixin_version(plugin_dir)
        if not isinstance(install, dict) or version is None:
            return False
        try:
            plugin_root = Path(str(plugin.get("rootDir", ""))).resolve(strict=False)
            install_path = Path(str(install.get("installPath", ""))).resolve(strict=False)
            expected_path = installed_dir.resolve(strict=False)
        except (OSError, ValueError):
            return False
        return (
            plugin_root == expected_path
            and install_path == expected_path
            and plugin.get("version") == version
            and install.get("version") == version
        )

    def _inspect_weixin_plugin(self) -> object:
        return self._run_openclaw_json(["plugins", "inspect", "openclaw-weixin", "--json"])

    def _validate_weixin_plugin(self) -> bool:
        plugin_dir = self._find_bundled_weixin_plugin()
        if plugin_dir is None:
            return False
        state_dir = Path.home() / ".openclaw"
        payload = self._inspect_weixin_plugin()
        if not self._weixin_registration_matches(
            payload,
            state_dir / "extensions" / "openclaw-weixin",
            plugin_dir,
        ):
            return False
        policy = getattr(self, "_weixin_policy_snapshot", None)
        if policy is None:
            policy = self._read_weixin_plugin_policy(state_dir)
        if policy is None:
            return False
        if policy.expects_enabled:
            return self._contains_enabled_weixin_plugin(payload)

        plugin = self._weixin_plugin_from_inspection(payload)
        if plugin is None:
            return False
        status = str(plugin.get("status", "")).lower()
        return (
            plugin.get("enabled") is False
            or plugin.get("activated") is False
            or status == "disabled"
        )

    def get_openclaw_upgrade_transaction_id(self) -> str | None:
        transaction = self._openclaw_transaction
        return transaction.manifest.transaction_id if transaction is not None else None

    def begin_openclaw_upgrade_validation(self) -> bool:
        if self.use_bundled_runtime:
            return self._validate_bundled_upgrade()
        transaction = self._openclaw_transaction
        if transaction is not None:
            transaction.mark_verifying()

        checks = [
            ("version", self._validate_installed_version),
        ]
        for name, check in checks:
            passed = bool(check())
            if transaction is not None:
                transaction.record_validation(name, passed)
            if not passed:
                self.log.error(f"OpenClaw validation failed: {name}")
                return False
        return True

    def validate_running_gateway(self) -> bool:
        transaction = self._openclaw_transaction
        started = time.monotonic()
        passed = bool(self._validate_gateway_health())
        self.log.info(
            f"Gateway /health timing: [{'success' if passed else 'failed'}] "
            f"{time.monotonic() - started:.2f}s"
        )
        if transaction is not None:
            transaction.record_validation("health", passed)
        if not passed:
            self.log.error("OpenClaw validation failed: health")
            return False
        self.log.info("Gateway health check passed; skipping post-install RPC queries.")
        return True

    def verify_openclaw_upgrade(self) -> bool:
        if not self.begin_openclaw_upgrade_validation():
            return False

        process = None
        try:
            process = self._start_validation_gateway()
            return self.validate_running_gateway()
        except Exception as error:
            self.log.error(str(error))
            return False
        finally:
            self._stop_validation_gateway(process)

    def commit_openclaw_upgrade(self) -> bool:
        if self.use_bundled_runtime:
            transaction = self._bundled_upgrade
            if transaction is None:
                return False
            for failure in transaction.commit():
                self.log.warn(f"Upgrade committed; previous program cleanup is pending: {failure}")
            self._bundled_upgrade = None
            bundled = getattr(self, "_bundled_install_manifest", None)
            if bundled is not None:
                try:
                    write_install_manifest(
                        self._install_manifest_path,
                        committed_install_manifest(
                            bundled,
                            getattr(self, "_successful_npm_registry", None)
                            or self._desired_npm_registry(),
                        ),
                    )
                    self._save_npm_registry_config(
                        getattr(self, "_successful_npm_registry", None)
                        or self._desired_npm_registry()
                    )
                except OSError as error:
                    self.log.warn(
                        f"Bundled upgrade committed but its cache marker could not be saved: {error}"
                    )
            return True
        transaction = self._openclaw_transaction
        if transaction is None:
            return True
        transaction.commit()
        bundled = getattr(self, "_bundled_install_manifest", None)
        if bundled is not None:
            selected_registry = (
                getattr(self, "_successful_npm_registry", None) or self._desired_npm_registry()
            )
            committed = committed_install_manifest(bundled, selected_registry)
            try:
                write_install_manifest(self._install_manifest_path, committed)
                self._save_npm_registry_config(selected_registry)
                self._persisted_install_manifest = committed
            except OSError as error:
                self.log.warn(f"Could not save committed install manifest: {error}")
        try:
            prune_previous_committed_backups(transaction.backup_root, keep=transaction.backup_dir)
        except OSError as error:
            self.log.warn(f"Could not prune an older OpenClaw backup: {error}")
        self._openclaw_transaction = None
        return True

    def rollback_openclaw_upgrade(self) -> bool:
        if self.use_bundled_runtime:
            if self._bundled_upgrade is None:
                return True
            try:
                if not self._package_upgrade_is_idle():
                    return False
                self._bundled_upgrade.rollback()
                self._bundled_upgrade = None
                self._desktop_runtime_root = None
                return True
            except Exception as error:
                self.log.error(
                    f"Bundled upgrade recovery is incomplete; rerun this installer: {error}"
                )
                self._bundled_upgrade.close()
                return False
        transaction = self._openclaw_transaction
        if transaction is None:
            return True
        if not self._rollback_openclaw_transaction(transaction):
            return False
        self._openclaw_transaction = None
        return True

    def _choose_npm_install_prefix(self) -> Path:
        """Return a writable directory to use as ``npm install -g --prefix``.

        Prefers ``self.node_dir`` (where Node.js itself lives) so the
        resulting ``openclaw.cmd`` sits next to ``node.exe`` on PATH.  If
        that directory isn't writable for the current user (typical for the
        per-machine MSI install under ``C:\\Program Files\\nodejs`` when the
        installer is run without elevation), fall back to the standard
        per-user npm prefix at ``%APPDATA%\\npm`` — a location both the
        deployer (`_find_openclaw_cmd`) and the Electron desktop
        (`resolveOpenClawEntry`) already know how to find.
        """
        candidate = self.node_dir
        try:
            candidate.mkdir(parents=True, exist_ok=True)
            probe = candidate / ".write-probe"
            probe.write_text("ok", encoding="utf-8")
            probe.unlink(missing_ok=True)
            return candidate
        except (OSError, PermissionError):
            appdata = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
            fallback = Path(appdata) / "npm"
            fallback.mkdir(parents=True, exist_ok=True)
            self.log.info(f"  {candidate} 不可写，改用用户目录 {fallback}（无需管理员权限）")
            return fallback

    def _patch_pi_ai_usage_streaming(self) -> None:
        """Force pi-ai's openai-completions provider to always emit
        ``stream_options: { include_usage: true }``.

        pi-ai guards this behind ``compat.supportsUsageInStreaming !== false``,
        and OpenClaw's ``normalizeModelCompat`` flips that flag to ``false``
        for any non-native OpenAI endpoint (hostname != api.openai.com),
        which suppresses usage in streaming for third-party proxies and
        causes the Usage dashboard to report 0 tokens. Patch the guard
        away so usage is always requested. Idempotent; safe to re-run.
        """
        candidates = []
        # Search both node_dir and the npm install prefix actually used
        # (these differ when we fell back to %APPDATA%\npm).
        roots: list[Path] = [self.node_dir]
        install_prefix = getattr(self, "install_prefix", None)
        if install_prefix and Path(install_prefix) not in roots:
            roots.append(Path(install_prefix))
        appdata = os.environ.get("APPDATA")
        if appdata:
            appdata_npm = Path(appdata) / "npm"
            if appdata_npm not in roots:
                roots.append(appdata_npm)
        for root in roots:
            for sub in (
                ("node_modules", "openclaw", "node_modules"),
                ("node_modules",),
                ("lib", "node_modules", "openclaw", "node_modules"),
                ("lib", "node_modules"),
            ):
                candidates.append(
                    root.joinpath(
                        *sub,
                        "@mariozechner",
                        "pi-ai",
                        "dist",
                        "providers",
                        "openai-completions.js",
                    )
                )
        target = next((p for p in candidates if p.exists()), None)
        if target is None:
            self.log.debug(
                "pi-ai openai-completions.js not found \u2014 skipping usage-streaming patch"
            )
            return
        try:
            original = target.read_text(encoding="utf-8")
        except Exception as exc:
            self.log.warn(f"  Could not read {target} for patch: {exc}")
            return
        marker = "params.stream_options = { include_usage: true };"
        guard_old = (
            "if (compat.supportsUsageInStreaming !== false) {\n"
            "        params.stream_options = { include_usage: true };\n"
            "    }"
        )
        if guard_old in original:
            patched = original.replace(guard_old, marker)
        elif marker in original and "supportsUsageInStreaming !== false" not in original:
            self.log.debug("  pi-ai usage-streaming patch already applied")
            return
        else:
            self.log.warn(
                "  pi-ai openai-completions.js did not match expected usage-streaming guard \u2014 skipping"
            )
            return
        try:
            backup = target.with_suffix(target.suffix + ".bak")
            if not backup.exists():
                backup.write_text(original, encoding="utf-8")
            target.write_text(patched, encoding="utf-8")
            self.log.info("  Patched pi-ai to always emit stream_options.include_usage")
        except Exception as exc:
            self.log.warn(f"  Failed to write pi-ai usage-streaming patch: {exc}")

    def warmup_compile_cache(self) -> bool:
        """Warm up Node.js compile cache by briefly starting the gateway.

        Node 22's NODE_COMPILE_CACHE stores V8 compiled bytecode so that
        subsequent starts skip JS parsing.  We run the gateway for a few
        seconds during install so the cache is pre-populated and the user's
        first real launch is fast.
        """
        self.log.step("Warming up compile cache for faster startup…")

        node = self.node_dir / "node.exe"
        # Search both node_dir and the npm install prefix actually used
        # (these differ when we fell back to %APPDATA%\npm).
        entry_roots: list[Path] = [self.node_dir]
        install_prefix = getattr(self, "install_prefix", None)
        if install_prefix and Path(install_prefix) not in entry_roots:
            entry_roots.append(Path(install_prefix))
        appdata = os.environ.get("APPDATA")
        if appdata:
            appdata_npm = Path(appdata) / "npm"
            if appdata_npm not in entry_roots:
                entry_roots.append(appdata_npm)
        entry: Path | None = None
        for root in entry_roots:
            for sub in (
                ("node_modules", "openclaw", "openclaw.mjs"),
                ("node_modules", "openclaw", "dist", "index.js"),
                ("lib", "node_modules", "openclaw", "openclaw.mjs"),
                ("lib", "node_modules", "openclaw", "dist", "index.js"),
            ):
                candidate = root.joinpath(*sub)
                if candidate.exists():
                    entry = candidate
                    break
            if entry:
                break
        if self._desktop_runtime_root is not None:
            node = DEFAULT_DESKTOP_DIR / "resources" / "node.exe"
            entry = self._desktop_runtime_root / "node_modules" / "openclaw" / "openclaw.mjs"
        if not node.exists() or entry is None:
            self.log.info("  Node or openclaw entry not found — skipping warmup")
            return True

        state_dir = Path.home() / ".openclaw"
        cache_dir = state_dir / "compile-cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        version_marker = cache_dir / ".microclaw-version"
        try:
            marker_matches = version_marker.read_text(encoding="utf-8").strip() == (
                OPENCLAW_TARGET_VERSION
            )
        except OSError:
            marker_matches = False
        cache_has_files = any(
            path.is_file() and path != version_marker for path in cache_dir.rglob("*")
        )
        if not self._openclaw_upgrade_required and cache_has_files:
            if not marker_matches:
                version_marker.write_text(OPENCLAW_TARGET_VERSION, encoding="utf-8")
            self.log.info("  Compile cache is current; skipping warmup")
            return True

        env = self._get_env()
        env["NODE_COMPILE_CACHE"] = str(cache_dir)
        env["NODE_OPTIONS"] = "--dns-result-order=ipv4first"
        env["NODE_ENV"] = "production"
        env["OPENCLAW_STATE_DIR"] = str(state_dir)

        try:
            # Start gateway, let it initialize (populates compile cache), then stop it
            proc = subprocess.Popen(
                [
                    str(node),
                    str(entry),
                    "gateway",
                    "run",
                    "--port",
                    "18789",
                    "--bind",
                    "loopback",
                    "--force",
                    "--allow-unconfigured",
                ],
                env=env,
                cwd=str(entry.parent),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=0x08000000,  # CREATE_NO_WINDOW
            )
            # Wait enough time for Node to parse and compile all modules
            time.sleep(8)
            # Kill the entire process tree (terminate alone may leave child node processes)
            proc.kill()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            # Also kill any node processes still listening on the warmup port
            try:
                subprocess.run(
                    [
                        "cmd",
                        "/c",
                        "for /f \"tokens=5\" %a in ('netstat -ano ^| findstr LISTENING ^| findstr :18789') do taskkill /PID %a /T /F >nul 2>&1",
                    ],
                    shell=True,
                    timeout=10,
                    creationflags=0x08000000,
                )
            except Exception:
                pass

            cached = sum(1 for _ in cache_dir.glob("**/*") if _.is_file())
            version_marker.write_text(OPENCLAW_TARGET_VERSION, encoding="utf-8")
            self.log.success(f"Compile cache warmed up ({cached} files in {cache_dir})")
            return True
        except Exception as e:
            self.log.warn(f"Compile cache warmup failed (non-fatal): {e}")
            return True  # non-fatal

    # ────────────────────── Managed Skills ──────────────────────

    def _get_bundled_skills_dir(self) -> Path | None:
        """Locate the skills/ directory bundled with the deployer.

        Searches (in order):
          1. PyInstaller _MEIPASS (frozen exe)
          2. Next to the running script / exe
          3. Repo root (parent of deployer/)
        Returns None if not found.
        """
        import sys

        candidates: list[Path] = []
        if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
            candidates.append(Path(sys._MEIPASS) / "skills")
        if getattr(sys, "frozen", False):
            candidates.append(Path(sys.executable).parent / "skills")
        # Repo layout: deployer/ is a sibling of skills/
        candidates.append(Path(__file__).resolve().parent.parent / "skills")
        for p in candidates:
            if p.is_dir():
                return p
        return None

    @staticmethod
    def _find_edge_executable() -> Path | None:
        """Locate Microsoft Edge on Windows, checking common install paths."""
        local_app = os.environ.get("LOCALAPPDATA", "")
        prog_files = os.environ.get("ProgramFiles", r"C:\Program Files")
        prog_x86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")

        candidates = []
        if local_app:
            candidates.append(Path(local_app, "Microsoft", "Edge", "Application", "msedge.exe"))
        candidates.append(Path(prog_files, "Microsoft", "Edge", "Application", "msedge.exe"))
        candidates.append(Path(prog_x86, "Microsoft", "Edge", "Application", "msedge.exe"))

        for p in candidates:
            if p.exists():
                return p
        return None

    def _deploy_managed_skills(self, openclaw_dir: Path) -> None:
        """Copy bundled managed skills into ~/.openclaw/skills/.

        Only copies skills that exist in MANAGED_SKILL_CATALOG.
        Existing skill directories are overwritten to ensure updates propagate.
        """
        from deployer.skill_catalog import MANAGED_SKILL_CATALOG

        src_dir = self._get_bundled_skills_dir()
        if src_dir is None:
            self.log.info("  No bundled skills directory found — skipping managed skill deployment")
            return

        dest_dir = openclaw_dir / "skills"
        deployed = 0
        for skill_name in MANAGED_SKILL_CATALOG:
            skill_src = src_dir / skill_name
            if not skill_src.is_dir():
                continue
            skill_dest = dest_dir / skill_name
            preserved_officecli = None
            try:
                if skill_name == "officecli":
                    existing_officecli = skill_dest / "bin" / "officecli.exe"
                    if existing_officecli.is_file():
                        preserved_officecli = existing_officecli.read_bytes()
                if skill_dest.exists():
                    shutil.rmtree(skill_dest)
                shutil.copytree(skill_src, skill_dest)
                if preserved_officecli is not None:
                    restored_officecli = skill_dest / "bin" / "officecli.exe"
                    if not restored_officecli.exists():
                        restored_officecli.parent.mkdir(parents=True, exist_ok=True)
                        restored_officecli.write_bytes(preserved_officecli)
                deployed += 1
                self.log.info(f"  Deployed managed skill: {skill_name}")
            except Exception as e:
                self.log.warn(f"  Failed to deploy skill '{skill_name}': {e}")

        if deployed:
            self.log.success(f"Deployed {deployed} managed skill(s) to {dest_dir}")
        else:
            self.log.info("  No managed skills to deploy")

    def _install_officecli(self, openclaw_dir: Path) -> None:
        """Download the OfficeCLI binary into the skill directory.

        OfficeCLI is a single-binary CLI for .docx/.xlsx/.pptx with no
        dependencies.  Downloads the exe from GitHub Releases to
        ~/.openclaw/skills/officecli/bin/ and adds it to the user PATH.

        Avoids the ``irm <url> | iex`` pattern which triggers Windows
        Defender Trojan:Win32/ClickFix.
        """
        self.log.step("Installing OfficeCLI…")

        install_dir = openclaw_dir / "skills" / "officecli" / "bin"

        # Check if already installed in skill dir
        existing_exe = install_dir / "officecli.exe"
        if existing_exe.exists():
            try:
                result = subprocess.run(
                    [str(existing_exe), "--version"],
                    capture_output=True,
                    timeout=10,
                    creationflags=_CREATE_NO_WINDOW,
                )
                if result.returncode == 0:
                    ver = result.stdout.decode().strip() or result.stderr.decode().strip()
                    self.log.success(f"OfficeCLI already installed: {ver}")
                    return
            except Exception:
                pass

        import tempfile
        import urllib.request

        exe_url = (
            "https://github.com/iOfficeAI/OfficeCli/releases/latest/download/officecli-win-x64.exe"
        )

        try:
            install_dir.mkdir(parents=True, exist_ok=True)
            dest_exe = install_dir / "officecli.exe"

            # Download to temp file first, then move
            self.log.info("  Downloading officecli from GitHub Releases…")
            tmp_fd, tmp_path = tempfile.mkstemp(suffix=".exe")
            os.close(tmp_fd)
            try:
                urllib.request.urlretrieve(exe_url, tmp_path)
                shutil.move(tmp_path, str(dest_exe))
            except Exception:
                os.unlink(tmp_path) if os.path.exists(tmp_path) else None
                raise

            # Verify the binary works
            result = subprocess.run(
                [str(dest_exe), "--version"],
                capture_output=True,
                timeout=10,
                creationflags=_CREATE_NO_WINDOW,
            )
            if result.returncode == 0:
                ver = result.stdout.decode().strip() or result.stderr.decode().strip()
                self.log.info(f"  OfficeCLI version: {ver}")
            else:
                self.log.warn("  OfficeCLI downloaded but --version check failed")

            # Add to user PATH if not already there
            import winreg

            install_dir_str = str(install_dir)
            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Environment",
                0,
                winreg.KEY_READ | winreg.KEY_WRITE,
            ) as key:
                try:
                    current_path, _ = winreg.QueryValueEx(key, "Path")
                except FileNotFoundError:
                    current_path = ""
                if install_dir_str.lower() not in current_path.lower():
                    new_path = (
                        f"{current_path};{install_dir_str}" if current_path else install_dir_str
                    )
                    winreg.SetValueEx(key, "Path", 0, winreg.REG_EXPAND_SZ, new_path)
                    self.log.info(f"  Added {install_dir_str} to user PATH")

            self.log.success("OfficeCLI installed successfully")
        except Exception as e:
            self.log.warn(f"OfficeCLI install failed (non-fatal): {e}")

    # ────────────────────── Configure + Gateway ──────────────────────

    def write_config(self) -> bool:
        """Write ~/.openclaw/openclaw.json with custom model provider.

        Uses models.providers with openai-completions API type so OpenClaw
        routes through the configured endpoint instead of direct Anthropic API.
        Also migrates any legacy config keys.
        """
        self.log.step("Writing OpenClaw configuration…")
        import json

        base_url = self.cfg.get("model.base_url", "")
        api_key = self.cfg.get("model.api_key", "")
        model_name = self.cfg.get("model.model_name", "claude-opus-4-7")
        port = self.cfg.get("gateway.port", 18789)
        bind = self.cfg.get("gateway.bind", "loopback")

        # Extract bare model id (strip provider prefix if present)
        bare_model = model_name.split("/")[-1] if "/" in model_name else model_name
        provider_model = f"custom/{bare_model}"

        openclaw_dir = Path.home() / ".openclaw"
        openclaw_dir.mkdir(parents=True, exist_ok=True)
        config_path = openclaw_dir / "openclaw.json"

        # Load existing config if present (preserve user's other settings)
        existing = {}
        new_configuration = not config_path.exists()
        if not new_configuration:
            try:
                existing = json.loads(config_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as error:
                self.log.error(f"Cannot read existing OpenClaw configuration: {error}")
                return False
            if not isinstance(existing, dict):
                self.log.error("Cannot update OpenClaw configuration: root must be an object")
                return False
        if new_configuration:
            # A new 11.13 policy is already authored for the externalized plugin.
            # Existing policies must go through Doctor, never be marked migrated here.
            existing["meta"] = {"migrations": {"skillWorkshopPlugin": True}}

        # ── Migrate legacy keys ──
        migrated = []
        if "agent" in existing:
            existing.pop("agent")
            migrated.append("removed legacy 'agent' key")
        # Remove old providers key from previous attempts
        if "providers" in existing:
            existing.pop("providers")
            migrated.append("removed invalid 'providers' key")

        if migrated:
            for m in migrated:
                self.log.info(f"  Config migration: {m}")

        # ── Gateway ──
        gw = existing.get("gateway", {})
        gw["port"] = port
        gw["bind"] = bind
        gw["mode"] = "local"
        # Ensure auth token exists (generate if missing)
        import secrets

        auth = gw.get("auth", {})
        if not auth.get("token"):
            auth["mode"] = "token"
            auth["token"] = secrets.token_hex(24)
            self.log.info("  Generated gateway auth token")
        gw["auth"] = auth
        existing["gateway"] = gw

        # ── Browser: default to Edge on Windows ──
        browser_cfg = existing.get("browser", {})
        if "executablePath" not in browser_cfg:
            edge_exe = self._find_edge_executable()
            if edge_exe:
                browser_cfg["executablePath"] = str(edge_exe)
                self.log.info(f"  Browser: Edge at {edge_exe}")
            else:
                self.log.info("  Browser: Edge not found — using openclaw auto-detection")
        browser_cfg.setdefault("enabled", True)
        existing["browser"] = browser_cfg

        # ── Model + provider: only write when api_key is configured ──
        if api_key and base_url:
            existing.setdefault("agents", {}).setdefault("defaults", {})["model"] = {
                "primary": provider_model,
            }

            # apiKey uses ${ENV_VAR} syntax so secrets stay in .env
            api_url = base_url.rstrip("/")
            if not api_url.endswith("/v1"):
                api_url += "/v1"

            existing["models"] = {
                "mode": "merge",
                "providers": {
                    "custom": {
                        "baseUrl": api_url,
                        "apiKey": "${OPENCLAW_MODEL_API_KEY}",
                        "api": "openai-completions",
                        "models": [
                            {
                                "id": bare_model,
                                "name": bare_model,
                                "reasoning": True,
                                "input": ["text", "image"],
                                "contextWindow": 200000,
                                "maxTokens": 16384,
                                "compat": {
                                    "supportsUsageInStreaming": True,
                                },
                            }
                        ],
                    }
                },
            }
        else:
            self.log.info("  No API key/base URL configured — skipping model provider")
            # Remove any existing invalid model provider entries to prevent
            # startup errors like "Invalid option" for api field
            VALID_API_TYPES = {
                "openai-completions",
                "openai-responses",
                "openai-codex-responses",
                "anthropic-messages",
                "google-generative-ai",
                "github-copilot",
                "bedrock-converse-stream",
                "ollama",
            }
            providers = existing.get("models", {}).get("providers", {})
            invalid = [
                name
                for name, cfg in providers.items()
                if isinstance(cfg, dict) and cfg.get("api") not in VALID_API_TYPES
            ]
            for name in invalid:
                self.log.warn(
                    f"  Removing invalid model provider '{name}' "
                    f"(api: {providers[name].get('api', '<missing>')})"
                )
                del providers[name]
            if invalid and not providers:
                existing.pop("models", None)

        # ── Web search ──
        brave_api_key = self.cfg.get("brave.api_key", "")
        try:
            existing_search = _search_config_object(
                _search_config_object(_search_config_object(existing, "tools"), "web"),
                "search",
            )
            plugins = _search_config_object(existing, "plugins")
            entries = _search_config_object(plugins, "entries")
            for plugin_id, _ in _SEARCH_PLUGINS.values():
                if plugin_id in entries:
                    _search_config_object(entries, plugin_id)
            for key in ("allow", "deny"):
                if key in plugins and not isinstance(plugins[key], list):
                    raise ValueError(f"plugins.{key} must be a list")
            existing_provider = existing_search.get("provider")
            if existing_provider is not None and not isinstance(existing_provider, str):
                raise ValueError("search.provider must be a string")
            existing_api_key = None
            if existing_provider in _SEARCH_PROVIDERS_REQUIRING_KEY:
                entry = _search_config_object(entries, existing_provider)
                plugin_config = _search_config_object(entry, "config")
                web_search = _search_config_object(plugin_config, "webSearch")
                existing_api_key = web_search.get("apiKey")
                if "apiKey" in web_search and not isinstance(existing_api_key, (str, dict)):
                    raise ValueError("webSearch.apiKey must be a string or secret reference")
                if "apiKey" in existing_search:
                    legacy_key = existing_search["apiKey"]
                    if not isinstance(legacy_key, (str, dict)):
                        raise ValueError("search.apiKey must be a string or secret reference")
                    if existing_api_key is None and (
                        isinstance(legacy_key, str)
                        and legacy_key.strip()
                        or isinstance(legacy_key, dict)
                        and legacy_key
                    ):
                        plugins = existing.setdefault("plugins", {})
                        entries = plugins.setdefault("entries", {})
                        entry = entries.setdefault(existing_provider, {})
                        entry.setdefault("enabled", True)
                        plugin_config = entry.setdefault("config", {})
                        plugin_config.setdefault("webSearch", {})["apiKey"] = legacy_key
                        existing_api_key = legacy_key
                    existing_search.pop("apiKey")
                    self.log.info("  Migrated the web search credential to its plugin")
            brave_disabled = bool(brave_api_key) and _search_plugin_disabled(plugins, "brave")
        except ValueError as error:
            self.log.error(f"Cannot update web search configuration: {error}")
            return False
        existing_search_usable = bool(existing_provider) and (
            existing_provider not in _SEARCH_PROVIDERS_REQUIRING_KEY
            or isinstance(existing_api_key, str)
            and bool(existing_api_key.strip())
            or isinstance(existing_api_key, dict)
            and bool(existing_api_key)
        )
        if existing_search.get("enabled") is False:
            self.log.info("  Preserving disabled web search configuration")
        elif existing_search_usable:
            self.log.info(f"  Preserving web search provider: {existing_search['provider']}")
        elif brave_disabled:
            self.log.warn("  brave web search plugin is disabled; preserving settings")
        elif brave_api_key:
            tools = existing.setdefault("tools", {})
            web = tools.setdefault("web", {})
            web["search"] = {"provider": "brave"}
            plugins = existing.setdefault("plugins", {})
            entries = plugins.setdefault("entries", {})
            entry = entries.setdefault("brave", {})
            entry.setdefault("enabled", True)
            plugin_config = entry.setdefault("config", {})
            plugin_config.setdefault("webSearch", {})["apiKey"] = "${BRAVE_API_KEY}"
            if isinstance(plugins.get("allow"), list):
                plugins["allow"] = list(dict.fromkeys([*plugins["allow"], "brave"]))
            self.log.info("  Brave Search API configured")
        elif existing_provider:
            self.log.warn(
                f"  Preserving incomplete {existing_provider} web search configuration; "
                "check the provider settings before using it"
            )
        else:
            self.log.info("  Web search is not configured; leaving search plugins unchanged")

        # ── Skill whitelist ──
        # Only applied when skills.enable is true in deployer config.
        if self.cfg.get("skills.enable", False):
            allow_bundled = self.cfg.get("skills.allowBundled", [])
            allow_managed = self.cfg.get("skills.allowManaged", [])

            skills_cfg = existing.get("skills", {})

            # Bundled skill restriction: allowBundled=[...] limits which built-in skills load.
            if allow_bundled:
                skills_cfg["allowBundled"] = allow_bundled
            else:
                self.log.warn(
                    "  Skill whitelist: allowBundled is empty — all bundled skills will load"
                )

            # Managed/workspace skill restriction: OpenClaw has no native allowlist for these,
            # so we enumerate any currently known managed skills and disable the ones not
            # on the whitelist via entries.<name>.enabled=false in openclaw.json.
            # An empty allowManaged list with enable=true disables ALL managed/workspace skills.
            if allow_managed is not None:
                from deployer.skill_catalog import MANAGED_SKILL_CATALOG

                entries = skills_cfg.get("entries", {})
                # The installer owns only its managed catalog. Preserve entries
                # created by the desktop app or by the user.
                tracked_names = set(MANAGED_SKILL_CATALOG.keys()) | set(allow_managed)
                for name in tracked_names:
                    entry = entries.get(name, {})
                    entry["enabled"] = name in allow_managed
                    entries[name] = entry
                skills_cfg["entries"] = entries

            existing["skills"] = skills_cfg
            self.log.info(
                f"  Skill whitelist: bundled={allow_bundled or 'all'}, "
                f"managed={allow_managed if allow_managed else 'none allowed'}"
            )
        else:
            self.log.info("  Skill whitelist: disabled (skills.enable=false in deployer config)")

        try:
            config_path.write_text(json.dumps(existing, indent=2), encoding="utf-8")
            self.log.success(f"Config written to {config_path}")
            if api_key and base_url:
                self.log.info(f"  Model: {provider_model}")
                self.log.info(f"  Provider: custom → {api_url}")
                self.log.info("  API type: openai-completions")
            else:
                self.log.info("  Model provider not configured — configure later in desktop app")
        except Exception as e:
            self.log.error(f"Config write failed: {e}")
            return False

        # ── Skill catalog (certification metadata for desktop app) ──
        catalog_path = openclaw_dir / "skill_catalog.json"
        try:
            catalog_path.write_text(
                json.dumps(export_catalog_json(), indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
            self.log.success(f"Skill catalog written to {catalog_path}")
        except Exception as e:
            self.log.warn(f"Skill catalog write failed (non-fatal): {e}")

        # ── Managed skill catalog (certification metadata for managed/workspace skills) ──
        managed_catalog_path = openclaw_dir / "managed_skill_catalog.json"
        try:
            managed_catalog_path.write_text(
                json.dumps(export_managed_catalog_json(), indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
            self.log.success(f"Managed skill catalog written to {managed_catalog_path}")
        except Exception as e:
            self.log.warn(f"Managed skill catalog write failed (non-fatal): {e}")

        # ── Deploy bundled managed skills to ~/.openclaw/skills/ ──
        self._deploy_managed_skills(openclaw_dir)

        # ── Install OfficeCLI binary (single exe, no dependencies) ──
        self._install_officecli(openclaw_dir)

        # ── Skill integrity snapshot (SHA-256 hashes + Ed25519 signature) ──
        # Must run AFTER deploying managed skills so the snapshot includes them.
        self._generate_skill_snapshot(openclaw_dir)

        # ── .env file (secrets) — write API keys ──
        env_path = openclaw_dir / ".env"
        brave_api_key = self.cfg.get("brave.api_key", "")
        env_lines = []
        if api_key:
            env_lines.append(f"OPENCLAW_MODEL_API_KEY={api_key}")
        if brave_api_key:
            env_lines.append(f"BRAVE_API_KEY={brave_api_key}")
        if env_lines:
            try:
                env_path.write_text(
                    "\n".join(env_lines) + "\n",
                    encoding="utf-8",
                )
                self.log.success(f"Environment written to {env_path}")
            except Exception as e:
                self.log.warn(f"Env file write: {e}")

        # Register rollback
        def _rollback_config(cp=str(config_path), ep=str(env_path)):
            for p in (cp, ep):
                try:
                    Path(p).unlink(missing_ok=True)
                except Exception:
                    pass

        self._register_rollback("删除配置文件", _rollback_config)

        return True

    def _generate_skill_snapshot(self, openclaw_dir: Path) -> None:
        """Run the Node.js script to generate skill integrity snapshot."""
        node_exe = (
            DEFAULT_DESKTOP_DIR / "resources" / "node.exe"
            if self._desktop_runtime_root is not None
            else self.node_dir / "node.exe"
        )
        if not node_exe.exists():
            self.log.warn("Node.js not found — skipping skill integrity snapshot")
            return

        # Locate the snapshot script (bundled in PyInstaller or in project root)
        import sys as _sys

        if getattr(_sys, "frozen", False) and hasattr(_sys, "_MEIPASS"):
            script = Path(_sys._MEIPASS) / "scripts" / "generate-skill-snapshot.js"
        else:
            script = (
                Path(__file__).resolve().parent.parent / "scripts" / "generate-skill-snapshot.js"
            )

        if not script.exists():
            self.log.warn(f"Snapshot script not found at {script} — skipping")
            return

        try:
            result = subprocess.run(
                [str(node_exe), str(script), "--state-dir", str(openclaw_dir)],
                capture_output=True,
                text=True,
                timeout=60,
                creationflags=_CREATE_NO_WINDOW,
            )
            if result.returncode == 0:
                self.log.success("Skill integrity snapshot generated")
                for line in result.stdout.strip().splitlines():
                    self.log.info(f"  {line}")
            else:
                self.log.warn(f"Snapshot generation failed: {result.stderr.strip()}")
        except Exception as e:
            self.log.warn(f"Snapshot generation failed (non-fatal): {e}")

    # ────────────────────── Desktop Client ──────────────────────

    def _find_local_desktop_zip(self) -> Path | None:
        """Look for a bundled desktop zip in _MEIPASS, next to exe, or project root."""
        import sys

        candidates = []
        # Bundled inside PyInstaller exe (_MEIPASS)
        if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
            candidates.append(Path(sys._MEIPASS) / "microclaw-portable.zip")
        # Next to the exe (distribution scenario)
        if getattr(sys, "frozen", False):
            candidates.append(Path(sys.executable).parent / "microclaw-portable.zip")
        # Project root (development scenario)
        project_root = Path(__file__).resolve().parent.parent
        candidates.append(project_root / "microclaw-portable.zip")
        candidates.append(project_root / "dist" / "microclaw-portable.zip")
        for p in candidates:
            if p.exists():
                return p
        return None

    def install_desktop_client(self) -> bool:
        """Install MicroClawDesktop (Electron portable).

        Priority: local zip next to exe > network download.
        """
        install_dir = DEFAULT_DESKTOP_DIR
        if self._desktop_install_is_current():
            self.log.info("桌面客户端与当前安装包一致，跳过解压")
            return self._prepare_desktop_runtime()

        # If already installed, overwrite with bundled version
        exe_path = install_dir / "MicroClawDesktop.exe"
        if exe_path.exists():
            self.log.info("检测到已有桌面客户端，将覆盖更新…")
            if self._desktop_process_roots(self._process_snapshot()):
                self.log.error(
                    "MicroClaw restarted during the upgrade. Exit it from the system tray and retry."
                )
                return False

        # 1. Try local bundled zip
        local_zip = self._find_local_desktop_zip()
        if local_zip:
            self.log.step(f"从本地安装桌面客户端 ({local_zip.name})…")
            return (
                self._extract_desktop_zip(local_zip, install_dir)
                and self._prepare_desktop_runtime()
            )

        # 2. Try network download
        download_url = self.cfg.get("desktop.download_url", "")
        if not download_url:
            self.log.warn("未找到本地桌面客户端包，也未配置下载地址，跳过客户端安装")
            return True  # Non-fatal

        if not download_url.startswith(("https://", "http://")):
            self.log.error(f"Invalid desktop download URL: {download_url!r}")
            return False

        self.log.step("下载 MicroClawDesktop 桌面客户端…")
        try:
            tmp_dir = Path(tempfile.mkdtemp(prefix="microclaw_"))
            zip_path = tmp_dir / "microclaw.zip"
            self._download_with_progress(download_url, zip_path)
            result = self._extract_desktop_zip(zip_path, install_dir)
            shutil.rmtree(tmp_dir, ignore_errors=True)
            return result and self._prepare_desktop_runtime()
        except Exception as e:
            self.log.error(f"桌面客户端下载失败: {e}")
            return False

    def _prepare_desktop_runtime(self) -> bool:
        self._desktop_runtime_root = None
        resources = DEFAULT_DESKTOP_DIR / "resources"
        if not (resources / "openclaw.asar").is_file():
            if self.use_bundled_runtime:
                self.log.error("The installer does not contain its required OpenClaw archive")
                return False
            return True
        executable = DEFAULT_DESKTOP_DIR / "MicroClawDesktop.exe"
        if not executable.is_file() or not (resources / "node.exe").is_file():
            self.log.error("The packaged desktop executable or Node runtime is missing")
            return False
        self.log.step("Preparing the bundled OpenClaw runtime before service startup…")
        if self._bundled_upgrade is not None:
            self._bundled_upgrade.track_runtime()
        install_timing = getattr(self, "install_timing", None)
        timing = RuntimePreparationTiming(
            self.log, context=install_timing.context() if install_timing else None
        )
        try:
            prepare_weixin = self.use_bundled_runtime
            prepare_bundled_plugins = self.use_bundled_runtime
            expected_todo_fingerprint = None
            expected_todo_dir_name = None
            if prepare_weixin:
                bundled_weixin = resources / "openclaw-weixin"
                metadata = json.loads((bundled_weixin / "package.json").read_text(encoding="utf-8"))
                if (
                    not isinstance(metadata, dict)
                    or metadata.get("microclaw", {}).get("nativeAccountStorageVersion") != 1
                    or not (bundled_weixin / "microclaw-runtime.json").is_file()
                    or self._bundled_upgrade is None
                ):
                    raise ValueError("The installer requires a reviewed native-state WeChat bundle")
                current_weixin = self._bundled_upgrade.state / "extensions" / "openclaw-weixin"
                if current_weixin.exists():
                    current_metadata = json.loads(
                        (current_weixin / "package.json").read_text(encoding="utf-8")
                    )
                    if current_metadata.get("name") != "@tencent-weixin/openclaw-weixin":
                        raise ValueError("Managed plugin identity differs: openclaw-weixin")
                self._bundled_upgrade.replace("plugin", "openclaw-weixin", None)
            if prepare_bundled_plugins:
                if self._bundled_upgrade is None:
                    raise ValueError("Bundled plugin preparation requires an active upgrade")
                expected_todo_fingerprint = self._verify_todo_plugin_source(
                    resources / _TODO_PLUGIN_ID
                )
                expected_todo_dir_name = f"{_TODO_PLUGIN_ID}-{expected_todo_fingerprint}"
                expected_qwen_fingerprint = self._verify_qwen_plugin_source(
                    resources / _QWEN_RESOURCE_DIR_NAME
                )
                expected_qwen_dir_name = f"{_QWEN_RESOURCE_DIR_NAME}-{expected_qwen_fingerprint}"
                self._bundled_upgrade.replace("bundled-plugin", expected_todo_dir_name, None)
                self._bundled_upgrade.replace("bundled-plugin", expected_qwen_dir_name, None)
            with timing.phase("preparation-total", summary=True):
                with timing.phase("environment-preparation"):
                    environment = self._get_env()
                    environment.pop("ELECTRON_RUN_AS_NODE", None)
                    # Pin OPENCLAW_STATE_DIR so fresh installs (before ~/.openclaw/openclaw.json
                    # exists) do not fall back to %APPDATA%\openclaw in getOpenClawStateDir().
                    target_state_dir = (
                        self._bundled_upgrade.state
                        if self._bundled_upgrade is not None
                        else Path.home() / ".openclaw"
                    )
                    environment["OPENCLAW_STATE_DIR"] = str(target_state_dir)
                    # Match the extractor's eight file consumers before the helper
                    # initializes libuv, while preserving an explicit user setting.
                    environment.setdefault("UV_THREADPOOL_SIZE", "8")
                with timing.phase("helper-process", summary=True):
                    try:
                        result = self._run(
                            [str(executable), "--prepare-installer-runtime"]
                            + (["--prepare-installer-weixin"] if prepare_weixin else [])
                            + (
                                [_INSTALLER_BUNDLED_PLUGINS_ARGUMENT]
                                if prepare_bundled_plugins
                                else []
                            ),
                            env=environment,
                            capture_output=True,
                            text=True,
                            encoding="utf-8",
                            errors="replace",
                            timeout=_DESKTOP_RUNTIME_PREPARATION_TIMEOUT,
                            timing=timing,
                        )
                    except subprocess.TimeoutExpired as error:
                        timing.forward_output(error.stdout)
                        timing.forward_output(error.stderr)
                        raise
                    with timing.phase("helper-output-forward"):
                        timing.forward_output(result.stdout)
                        timing.forward_output(result.stderr)
                    if result.returncode != 0:
                        detail = (result.stderr or result.stdout or "").strip()[-1500:]
                        raise RuntimeError(
                            f"Desktop runtime helper exited with code {result.returncode}: {detail}"
                        )
                with timing.phase("result-validation"):
                    receipts = [
                        json.loads(line[len(_DESKTOP_RUNTIME_RECEIPT) :])
                        for line in result.stdout.splitlines()
                        if line.startswith(_DESKTOP_RUNTIME_RECEIPT)
                    ]
                    if len(receipts) != 1 or not isinstance(receipts[0], dict):
                        raise ValueError("The desktop did not confirm runtime preparation")
                    if prepare_weixin:
                        weixin_receipts = [
                            json.loads(line[len("MICROCLAW_INSTALLER_WEIXIN ") :])
                            for line in result.stdout.splitlines()
                            if line.startswith("MICROCLAW_INSTALLER_WEIXIN ")
                        ]
                        expected_weixin = json.loads(
                            (bundled_weixin / "microclaw-runtime.json").read_text(encoding="utf-8")
                        )
                        if (
                            len(weixin_receipts) != 1
                            or not isinstance(weixin_receipts[0], dict)
                            or weixin_receipts[0].get("nativeAccountStorageVersion") != 1
                            or weixin_receipts[0].get("packageVersion") != metadata["version"]
                            or weixin_receipts[0].get("treeSha256")
                            != expected_weixin.get("treeSha256")
                            or not self._weixin_payload_matches(
                                bundled_weixin,
                                self._bundled_upgrade.state / "extensions" / "openclaw-weixin",
                            )
                        ):
                            raise ValueError(
                                "The desktop did not confirm the native-state WeChat bundle"
                            )
                    if prepare_bundled_plugins:
                        plugin_receipts = [
                            json.loads(line[len(_INSTALLER_BUNDLED_PLUGINS_RECEIPT) :])
                            for line in result.stdout.splitlines()
                            if line.startswith(_INSTALLER_BUNDLED_PLUGINS_RECEIPT)
                        ]
                        if len(plugin_receipts) != 1 or not isinstance(plugin_receipts[0], dict):
                            raise ValueError(
                                "The desktop did not confirm bundled plugin preparation"
                            )
                        todo_receipt = plugin_receipts[0].get("microclawTodos")
                        qwen_receipt = plugin_receipts[0].get("openclawQwen")
                        expected_todo_root = (
                            self._bundled_upgrade.state / "bundled-plugins" / expected_todo_dir_name
                        )
                        expected_qwen_root = (
                            self._bundled_upgrade.state / "bundled-plugins" / expected_qwen_dir_name
                        )
                        if (
                            not isinstance(todo_receipt, dict)
                            or todo_receipt.get("id") != _TODO_PLUGIN_ID
                            or todo_receipt.get("hostVersion") != OPENCLAW_TARGET_VERSION
                            or todo_receipt.get("fingerprint") != expected_todo_fingerprint
                            or not isinstance(todo_receipt.get("runtimeRoot"), str)
                            or Path(todo_receipt["runtimeRoot"]).resolve()
                            != expected_todo_root.resolve()
                            or not isinstance(qwen_receipt, dict)
                            or qwen_receipt.get("id") != _QWEN_PLUGIN_ID
                            or qwen_receipt.get("hostVersion") != OPENCLAW_TARGET_VERSION
                            or qwen_receipt.get("fingerprint") != expected_qwen_fingerprint
                            or not isinstance(qwen_receipt.get("runtimeRoot"), str)
                            or Path(qwen_receipt["runtimeRoot"]).resolve()
                            != expected_qwen_root.resolve()
                            or not self._bundled_plugins_match(
                                resources, self._bundled_upgrade.state
                            )
                        ):
                            raise ValueError(
                                "The desktop did not confirm the prepared bundled plugins"
                            )
                    runtime_root = Path(receipts[0]["runtimeRoot"])
                    appdata = Path(
                        os.environ.get("APPDATA", str(Path.home() / "AppData" / "Roaming"))
                    )
                    expected_root = appdata / "microclaw" / "runtime" / "openclaw"
                    if runtime_root.resolve() != expected_root.resolve():
                        raise ValueError("The desktop prepared an unexpected runtime directory")
                    package_dir = runtime_root / "node_modules" / "openclaw"
                    package = json.loads((package_dir / "package.json").read_text(encoding="utf-8"))
                    if (
                        not (package_dir / "openclaw.mjs").is_file()
                        or not (runtime_root / ".microclaw-version")
                        .read_text(encoding="utf-8")
                        .strip()
                        or not isinstance(package, dict)
                        or package.get("name") != "openclaw"
                        or package.get("version") != OPENCLAW_TARGET_VERSION
                    ):
                        raise ValueError("The prepared OpenClaw runtime is incomplete")
                    if prepare_bundled_plugins:
                        self._sync_bundled_plugin_load_paths(
                            self._bundled_upgrade.state,
                            expected_todo_root,
                            expected_qwen_root,
                        )
                    self._desktop_runtime_root = runtime_root
        except (
            OSError,
            ValueError,
            KeyError,
            TypeError,
            RuntimeError,
            subprocess.TimeoutExpired,
        ) as error:
            self.log.error(f"Bundled OpenClaw runtime preparation failed: {error}")
            return False
        self.log.success(f"Bundled OpenClaw runtime is ready: {runtime_root}")
        if self.use_bundled_runtime:
            for name, package_name in (("llama-cpp", "@openclaw/llama-cpp-provider"),):
                plugin = Path.home() / ".openclaw" / "extensions" / name
                if plugin.exists():
                    metadata = json.loads((plugin / "package.json").read_text(encoding="utf-8"))
                    if metadata.get("name") != package_name:
                        raise ValueError(f"Managed plugin identity differs: {name}")
                self._bundled_upgrade.bind_plugin_peer(name)
            shim = DEFAULT_DESKTOP_DIR / "microclaw-openclaw.cmd"
            content = (
                "@echo off\r\nsetlocal\r\n"
                'if exist "%~dp0upgrade\\.bundled-upgrade-active" (echo MicroClaw upgrade requires completion. 1>&2 & exit /b 2)\r\n'
                'set "ELECTRON_RUN_AS_NODE="\r\n'
                'set "OPENCLAW_STATE_DIR=%USERPROFILE%\\.openclaw"\r\n'
                '"%~dp0resources\\node.exe" "%APPDATA%\\microclaw\\runtime\\openclaw\\node_modules\\openclaw\\openclaw.mjs" %*\r\n'
                "exit /b %errorlevel%\r\n"
            )
            with tempfile.TemporaryDirectory(
                prefix="cli-", dir=self._bundled_upgrade.backup_dir
            ) as temporary:
                staged = Path(temporary) / shim.name
                staged.write_bytes(content.encode("utf-8"))
                self._bundled_upgrade.replace("desktop", shim.name, staged)
            self._add_to_user_path(str(DEFAULT_DESKTOP_DIR))
        return True

    def _extract_desktop_zip(self, zip_path: Path, install_dir: Path) -> bool:
        """Replace bundled desktop payloads without deleting installer state."""
        if self.use_bundled_runtime:
            manifest = getattr(self, "_bundled_install_manifest", None) or {}
            expected = manifest.get("desktopArchiveSha256")
            if expected:
                with zip_path.open("rb") as stream:
                    actual = hashlib.file_digest(stream, "sha256").hexdigest()
                if actual != expected:
                    self.log.error("The desktop ZIP does not match the installer manifest")
                    return False
        if not zipfile.is_zipfile(zip_path):
            self.log.error("文件不是有效的 zip 包")
            return False

        self.log.step("解压桌面客户端…")
        install_dir.mkdir(parents=True, exist_ok=True)

        work = Path(tempfile.mkdtemp(prefix=".desktop-install-", dir=install_dir))
        payload = work / "payload"
        previous = work / "previous"
        preserve_work = False
        try:
            with zipfile.ZipFile(zip_path, "r") as archive:
                for member in archive.infolist():
                    destination = (payload / member.filename).resolve()
                    if not destination.is_relative_to(payload.resolve()):
                        raise ValueError("Desktop archive entry escaped the staging directory")
                archive.extractall(payload)

            executable = payload / "MicroClawDesktop.exe"
            if not executable.is_file():
                subdirectories = [entry for entry in payload.iterdir() if entry.is_dir()]
                if len(subdirectories) == 1:
                    nested_executable = subdirectories[0] / "MicroClawDesktop.exe"
                    if nested_executable.is_file():
                        payload = subdirectories[0]
                        executable = nested_executable
            if not executable.is_file():
                executables = [entry for entry in payload.glob("*.exe") if entry.is_file()]
                if not executables:
                    self.log.error("解压后未找到可执行文件")
                    return False
                executable = executables[0]

            previous.mkdir()
            if self._bundled_upgrade is not None:
                for required in (
                    "MicroClawDesktop.exe",
                    "resources/app.asar",
                    "resources/node.exe",
                    "resources/openclaw.asar",
                ):
                    if not (payload / required).is_file():
                        raise ValueError(f"Incomplete bundled desktop payload: {required}")
                for source in sorted(payload.iterdir()):
                    self._bundled_upgrade.replace("desktop", source.name, source)
                self.log.success(f"Desktop payload published with rollback retained: {install_dir}")
                return True
            replaced: list[tuple[Path, Path | None]] = []
            try:
                for source in sorted(payload.iterdir()):
                    destination = install_dir / source.name
                    backup = None
                    if destination.exists() or destination.is_symlink():
                        backup = previous / source.name
                        destination.replace(backup)
                    replaced.append((destination, backup))
                    source.replace(destination)
            except Exception as publication_error:
                restoration_errors = []
                for destination, backup in reversed(replaced):
                    try:
                        if destination.is_dir() and not destination.is_symlink():
                            shutil.rmtree(destination)
                        elif destination.exists() or destination.is_symlink():
                            destination.unlink()
                        if backup is not None:
                            backup.replace(destination)
                    except OSError as restoration_error:
                        restoration_errors.append(f"{destination}: {restoration_error}")
                if restoration_errors:
                    preserve_work = True
                    raise RuntimeError(
                        f"Desktop publication failed: {publication_error}; "
                        f"restoration failed: {'; '.join(restoration_errors)}; "
                        f"recovery files retained at {work}"
                    ) from publication_error
                raise

            self.log.success(f"桌面客户端安装到 {install_dir} (exe: {executable.name})")

            def _rollback_desktop(directory=str(install_dir)):
                shutil.rmtree(directory, ignore_errors=True)

            self._register_rollback("删除桌面客户端", _rollback_desktop)
            return True
        except Exception as error:
            self.log.error(f"解压失败: {error}")
            return False
        finally:
            if not preserve_work:
                try:
                    shutil.rmtree(work)
                except OSError as error:
                    self.log.warn(f"Could not clean temporary desktop files at {work}: {error}")

    def _find_desktop_exe(self) -> Path | None:
        """Find the desktop client exe."""
        install_dir = DEFAULT_DESKTOP_DIR
        # Primary name
        exe = install_dir / "MicroClawDesktop.exe"
        if exe.exists():
            return exe
        # Fallback: any exe in the directory
        exes = list(install_dir.glob("*.exe"))
        return exes[0] if exes else None

    # ────────────────────── Weixin Plugin ──────────────────────

    def _find_bundled_weixin_plugin(self) -> Path | None:
        """Find the bundled openclaw-weixin plugin directory."""
        import sys

        candidates = []
        # Bundled inside PyInstaller exe (_MEIPASS)
        if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
            candidates.append(Path(sys._MEIPASS) / "plugins" / "openclaw-weixin")
        # Next to the exe (distribution scenario)
        if getattr(sys, "frozen", False):
            candidates.append(Path(sys.executable).parent / "plugins" / "openclaw-weixin")
        # Project root (development scenario)
        project_root = Path(__file__).resolve().parent.parent
        candidates.append(project_root / "dist" / "openclaw-weixin")
        for p in candidates:
            if p.is_dir() and (p / "package.json").exists():
                try:
                    package = json.loads((p / "package.json").read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError) as error:
                    self.log.warn(f"Could not read bundled Weixin metadata at {p}: {error}")
                    continue
                compatibility = package.get("microclaw") if isinstance(package, dict) else None
                if (
                    isinstance(compatibility, dict)
                    and compatibility.get("sdkCompatibility") == OPENCLAW_TARGET_VERSION
                    and (p / "dist" / "index.js").is_file()
                ):
                    return p
                self.log.warn(
                    f"Weixin bundle at {p} is not staged for OpenClaw {OPENCLAW_TARGET_VERSION}; "
                    "rebuild the installer with build.ps1."
                )
        return None

    @staticmethod
    def _plugin_payload_files(root: Path) -> set[Path]:
        files: set[Path] = set()
        for directory, dirnames, filenames in os.walk(root, followlinks=False):
            relative_directory = Path(directory).relative_to(root)
            if relative_directory == Path("node_modules"):
                # OpenClaw may add this peer-dependency link after installation.
                dirnames[:] = [name for name in dirnames if name != "openclaw"]
            for filename in filenames:
                files.add(relative_directory / filename)
        return files

    @staticmethod
    def _files_match(source: Path, installed: Path) -> bool:
        if source.stat().st_size != installed.stat().st_size:
            return False
        source_hash = hashlib.sha256()
        installed_hash = hashlib.sha256()
        with source.open("rb") as source_file, installed.open("rb") as installed_file:
            for chunk in iter(lambda: source_file.read(256 * 1024), b""):
                source_hash.update(chunk)
            for chunk in iter(lambda: installed_file.read(256 * 1024), b""):
                installed_hash.update(chunk)
        return source_hash.digest() == installed_hash.digest()

    def _weixin_payload_matches(self, bundled: Path, installed: Path) -> bool:
        if not installed.is_dir():
            return False
        try:
            bundled_files = self._plugin_payload_files(bundled)
            installed_files = self._plugin_payload_files(installed)
            if not bundled_files or bundled_files != installed_files:
                return False
            return all(
                self._files_match(bundled / relative, installed / relative)
                for relative in bundled_files
            )
        except OSError as error:
            self.log.info(f"  插件完整性检查失败，将重新安装: {error}")
            return False

    @classmethod
    def _verify_todo_plugin_source(cls, source: Path) -> str:
        plain_path(source)
        if not source.is_dir():
            raise ValueError("Invalid Todo plugin bundle")
        digest = hashlib.sha256()
        raw_files: dict[str, bytes] = {}
        for name in _TODO_PLUGIN_ASSETS:
            file_path = source / name
            meta = file_path.lstat()
            if (
                not stat.S_ISREG(meta.st_mode)
                or file_path.is_symlink()
                or meta.st_nlink != 1
                or meta.st_size > _TODO_PLUGIN_MAX_FILE_BYTES
            ):
                raise ValueError("Invalid Todo bundle file")
            data = file_path.read_bytes()
            raw_files[name] = data
            digest.update(name.encode("utf-8"))
            digest.update(data)
        plugin = json.loads(raw_files["package.json"].decode("utf-8"))
        manifest = json.loads(raw_files["openclaw.plugin.json"].decode("utf-8"))
        extensions = (
            plugin.get("openclaw", {}).get("extensions") if isinstance(plugin, dict) else None
        )
        if (
            not isinstance(plugin, dict)
            or not isinstance(manifest, dict)
            or plugin.get("name") != _TODO_PLUGIN_PACKAGE
            or plugin.get("peerDependencies", {}).get("openclaw") != OPENCLAW_TARGET_VERSION
            or manifest.get("id") != _TODO_PLUGIN_ID
            or not isinstance(extensions, list)
            or not extensions
            or extensions[0] != "./index.mjs"
        ):
            raise ValueError(
                "The installer requires a reviewed Todo plugin bundle for the target OpenClaw"
            )
        return digest.hexdigest()

    @classmethod
    def _verify_qwen_plugin_source(cls, source: Path) -> str:
        plain_path(source)
        if not source.is_dir():
            raise ValueError("Invalid Qwen provider plugin bundle")
        manifest_path = source / _QWEN_PLUGIN_MANIFEST
        manifest_meta = manifest_path.lstat()
        if not stat.S_ISREG(manifest_meta.st_mode) or manifest_path.is_symlink():
            raise ValueError("Invalid Qwen runtime manifest")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if (
            not isinstance(manifest, dict)
            or manifest.get("contract") != _QWEN_PLUGIN_CONTRACT
            or manifest.get("packageName") != _QWEN_PLUGIN_PACKAGE
            or manifest.get("pluginId") != _QWEN_PLUGIN_ID
            or not isinstance(manifest.get("packageVersion"), str)
            or not manifest["packageVersion"]
            or manifest.get("hostVersion") != OPENCLAW_TARGET_VERSION
            or not isinstance(manifest.get("treeSha256"), str)
            or re.fullmatch(r"[a-f0-9]{64}", manifest["treeSha256"]) is None
            or not isinstance(manifest.get("files"), list)
            or not manifest["files"]
        ):
            raise ValueError(
                "The installer requires a reviewed Qwen plugin bundle for the target OpenClaw"
            )
        recorded_files: list[tuple[str, int, str]] = []
        seen: set[str] = set()
        for entry in manifest["files"]:
            if not isinstance(entry, dict):
                raise ValueError("Invalid Qwen manifest file entry")
            rel = entry.get("path")
            size = entry.get("size")
            file_hash = entry.get("sha256")
            if (
                not isinstance(rel, str)
                or not rel
                or "\\" in rel
                or rel.startswith("/")
                or any(part in ("", ".", "..") for part in rel.split("/"))
                or not isinstance(size, int)
                or isinstance(size, bool)
                or size < 0
                or not isinstance(file_hash, str)
                or re.fullmatch(r"[a-f0-9]{64}", file_hash) is None
                or rel in seen
            ):
                raise ValueError("Invalid Qwen manifest file metadata")
            seen.add(rel)
            recorded_files.append((rel, size, file_hash))
        expected_tree = hashlib.sha256(
            "\n".join(
                f"{rel}|{size}|{file_hash}" for rel, size, file_hash in recorded_files
            ).encode("utf-8")
        ).hexdigest()
        if expected_tree != manifest["treeSha256"]:
            raise ValueError("Qwen runtime tree digest mismatch")

        actual_files: list[str] = []

        def visit(directory: Path) -> None:
            for item in directory.iterdir():
                rel = item.relative_to(source).as_posix()
                if rel == _QWEN_PLUGIN_MANIFEST:
                    continue
                meta = item.lstat()
                if item.is_symlink():
                    raise ValueError(f"Qwen bundle must not contain links: {rel}")
                if stat.S_ISDIR(meta.st_mode):
                    visit(item)
                elif stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1:
                    actual_files.append(rel)
                else:
                    raise ValueError(f"Qwen bundle contains unsupported entry: {rel}")

        visit(source)
        if sorted(actual_files) != sorted(seen):
            raise ValueError("Qwen bundle file tree does not match its manifest")
        for rel, size, file_hash in recorded_files:
            file_path = source.joinpath(*rel.split("/"))
            data = file_path.read_bytes()
            if len(data) != size or hashlib.sha256(data).hexdigest() != file_hash:
                raise ValueError(f"Qwen bundle file integrity failed: {rel}")

        pkg = json.loads((source / "package.json").read_text(encoding="utf-8"))
        plugin_manifest = json.loads((source / "openclaw.plugin.json").read_text(encoding="utf-8"))
        openclaw_meta = pkg.get("openclaw", {}) if isinstance(pkg, dict) else {}
        runtime_extensions = (
            openclaw_meta.get("runtimeExtensions") if isinstance(openclaw_meta, dict) else None
        )
        extensions = openclaw_meta.get("extensions") if isinstance(openclaw_meta, dict) else None
        has_entry = (
            isinstance(runtime_extensions, list) and "./dist/index.js" in runtime_extensions
        ) or (isinstance(extensions, list) and "./dist/index.js" in extensions)
        if (
            not isinstance(pkg, dict)
            or not isinstance(plugin_manifest, dict)
            or pkg.get("name") != _QWEN_PLUGIN_PACKAGE
            or pkg.get("version") != manifest["packageVersion"]
            or plugin_manifest.get("id") != _QWEN_PLUGIN_ID
            or not has_entry
            or not (source / "dist" / "index.js").is_file()
        ):
            raise ValueError("Qwen bundle package identity is invalid")
        return manifest["treeSha256"]

    def _bundled_plugins_match(self, resources: Path, state_dir: Path) -> bool:
        try:
            todo_source = resources / _TODO_PLUGIN_ID
            expected_todo_fp = self._verify_todo_plugin_source(todo_source)
            installed_todo = state_dir / "bundled-plugins" / f"{_TODO_PLUGIN_ID}-{expected_todo_fp}"
            plain_path(installed_todo)
            if not installed_todo.is_dir():
                return False
            if sorted(os.listdir(installed_todo)) != sorted(_TODO_PLUGIN_ASSETS):
                return False
            for name in _TODO_PLUGIN_ASSETS:
                file_path = installed_todo / name
                meta = file_path.lstat()
                if (
                    not stat.S_ISREG(meta.st_mode)
                    or file_path.is_symlink()
                    or meta.st_nlink != 1
                    or file_path.read_bytes() != (todo_source / name).read_bytes()
                ):
                    return False

            qwen_source = resources / _QWEN_RESOURCE_DIR_NAME
            expected_qwen_fp = self._verify_qwen_plugin_source(qwen_source)
            installed_qwen = (
                state_dir / "bundled-plugins" / f"{_QWEN_RESOURCE_DIR_NAME}-{expected_qwen_fp}"
            )
            if self._verify_qwen_plugin_source(installed_qwen) != expected_qwen_fp:
                return False
            return (installed_qwen / _QWEN_PLUGIN_MANIFEST).read_bytes() == (
                qwen_source / _QWEN_PLUGIN_MANIFEST
            ).read_bytes()
        except (OSError, ValueError, KeyError, TypeError) as error:
            self.log.info(f"  内置插件完整性检查失败: {error}")
            return False

    def _sync_bundled_plugin_load_paths(
        self,
        state_dir: Path,
        todo_root: Path,
        qwen_root: Path,
    ) -> bool:
        config_path = state_dir / "openclaw.json"
        if not config_path.exists():
            return False
        config = json.loads(config_path.read_text(encoding="utf-8"))
        if not isinstance(config, dict):
            raise ValueError("Cannot update OpenClaw configuration: root must be an object")
        plugins = config.get("plugins")
        if plugins is None:
            return False
        if not isinstance(plugins, dict):
            raise ValueError("plugins must be an object")
        entries = plugins.get("entries")
        if entries is not None and not isinstance(entries, dict):
            raise ValueError("plugins.entries must be an object")
        allow = plugins.get("allow")
        if allow is not None and not isinstance(allow, list):
            raise ValueError("plugins.allow must be a list")
        deny = plugins.get("deny", [])
        if not isinstance(deny, list):
            raise ValueError("plugins.deny must be a list")
        load_cfg = plugins.get("load")
        if load_cfg is not None and not isinstance(load_cfg, dict):
            raise ValueError("plugins.load must be an object")
        existing_paths = load_cfg.get("paths") if isinstance(load_cfg, dict) else None
        if existing_paths is not None and (
            not isinstance(existing_paths, list)
            or any(not isinstance(item, str) for item in existing_paths)
        ):
            raise ValueError("plugins.load.paths must be a list of strings")

        bundled_parent_norm = os.path.normcase(
            os.path.normpath(os.path.abspath(str(state_dir / "bundled-plugins")))
        )
        todo_target = str(todo_root)
        qwen_target = str(qwen_root)

        def is_managed_todo_path(candidate: str) -> bool:
            if not (os.path.isabs(candidate) or ntpath.isabs(candidate)):
                return False
            normalized = os.path.normpath(os.path.abspath(candidate))
            parent, base = os.path.split(normalized)
            return (
                os.path.normcase(parent) == bundled_parent_norm
                and _TODO_PLUGIN_DIR_RE.fullmatch(base) is not None
            )

        def is_managed_qwen_path(candidate: str) -> bool:
            if not (os.path.isabs(candidate) or ntpath.isabs(candidate)):
                return False
            normalized = os.path.normpath(os.path.abspath(candidate))
            parent, base = os.path.split(normalized)
            return (
                os.path.normcase(parent) == bundled_parent_norm
                and _QWEN_PLUGIN_DIR_RE.fullmatch(base) is not None
            )

        updated_paths: list[str] = []
        seen_todo = False
        seen_qwen = False
        for item in existing_paths or []:
            if is_managed_todo_path(item):
                if not seen_todo:
                    updated_paths.append(todo_target)
                    seen_todo = True
            elif is_managed_qwen_path(item):
                if not seen_qwen:
                    updated_paths.append(qwen_target)
                    seen_qwen = True
            else:
                updated_paths.append(item)

        def is_explicitly_enabled(plugin_id: str) -> bool:
            if plugins.get("enabled") is False or plugin_id in deny:
                return False
            if isinstance(allow, list) and plugin_id not in allow:
                return False
            if not isinstance(entries, dict):
                return False
            entry = entries.get(plugin_id)
            return isinstance(entry, dict) and entry.get("enabled") is True

        if is_explicitly_enabled(_TODO_PLUGIN_ID) and not seen_todo:
            updated_paths.append(todo_target)
            seen_todo = True
        if is_explicitly_enabled(_QWEN_PLUGIN_ID) and not seen_qwen:
            updated_paths.append(qwen_target)
            seen_qwen = True

        if existing_paths is None and not updated_paths:
            return False
        if existing_paths == updated_paths:
            return False
        plugins.setdefault("load", {})["paths"] = updated_paths
        _atomic_json_write(config_path, config)
        self.log.info("  Updated bundled plugin load paths for target OpenClaw runtime")
        return True

    def _verify_no_stale_bundled_plugin_load_paths(self, resources: Path, state_dir: Path) -> None:
        config_path = state_dir / "openclaw.json"
        if not config_path.exists():
            return
        config = json.loads(config_path.read_text(encoding="utf-8"))
        if not isinstance(config, dict):
            return
        paths = config.get("plugins", {}).get("load", {}).get("paths")
        if not isinstance(paths, list):
            return
        expected_todo_dir = (
            f"{_TODO_PLUGIN_ID}-{self._verify_todo_plugin_source(resources / _TODO_PLUGIN_ID)}"
        )
        expected_qwen_dir = (
            f"{_QWEN_RESOURCE_DIR_NAME}-"
            f"{self._verify_qwen_plugin_source(resources / _QWEN_RESOURCE_DIR_NAME)}"
        )
        bundled_parent_norm = os.path.normcase(
            os.path.normpath(os.path.abspath(str(state_dir / "bundled-plugins")))
        )
        for item in paths:
            if not isinstance(item, str) or not (os.path.isabs(item) or ntpath.isabs(item)):
                continue
            normalized = os.path.normpath(os.path.abspath(item))
            parent, base = os.path.split(normalized)
            if (
                os.path.normcase(parent) == bundled_parent_norm
                and _TODO_PLUGIN_DIR_RE.fullmatch(base) is not None
                and base != expected_todo_dir
            ):
                raise ValueError(
                    "OpenClaw configuration still references an outdated bundled Todo plugin"
                )
            if (
                os.path.normcase(parent) == bundled_parent_norm
                and _QWEN_PLUGIN_DIR_RE.fullmatch(base) is not None
                and base != expected_qwen_dir
            ):
                raise ValueError(
                    "OpenClaw configuration still references an outdated bundled Qwen plugin"
                )

    @staticmethod
    def _read_weixin_plugin_policy(state_dir: Path) -> WeixinPluginPolicy | None:
        config_path = state_dir / "openclaw.json"
        try:
            config = json.loads(config_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return WeixinPluginPolicy(
                False,
                None,
                False,
                None,
                False,
                None,
                False,
                None,
            )
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(config, dict):
            return None
        plugins = config.get("plugins")
        if plugins is None:
            return WeixinPluginPolicy(
                False,
                None,
                False,
                None,
                False,
                None,
                False,
                None,
            )
        if not isinstance(plugins, dict):
            return None
        plugins_enabled_present = "enabled" in plugins
        plugins_enabled = plugins.get("enabled")
        if plugins_enabled_present and not isinstance(plugins_enabled, bool):
            return None
        entries = plugins.get("entries")
        if entries is not None and not isinstance(entries, dict):
            return None
        entry_present = isinstance(entries, dict) and "openclaw-weixin" in entries
        entry = entries.get("openclaw-weixin") if isinstance(entries, dict) else None
        if entry_present and not isinstance(entry, dict):
            return None

        values: dict[str, list[str] | None] = {}
        presence: dict[str, bool] = {}
        for key in ("allow", "deny"):
            presence[key] = key in plugins
            value = plugins.get(key)
            if presence[key] and (
                not isinstance(value, list) or not all(isinstance(item, str) for item in value)
            ):
                return None
            values[key] = list(value) if isinstance(value, list) else None
        return WeixinPluginPolicy(
            plugins_enabled_present=plugins_enabled_present,
            plugins_enabled=plugins_enabled if isinstance(plugins_enabled, bool) else None,
            entry_present=entry_present,
            entry=dict(entry) if isinstance(entry, dict) else None,
            allow_present=presence["allow"],
            allow=values["allow"],
            deny_present=presence["deny"],
            deny=values["deny"],
        )

    def _restore_weixin_plugin_policy(
        self,
        openclaw_cmd: list[str],
        env: dict[str, str],
        policy: WeixinPluginPolicy,
    ) -> bool:
        replace_paths: list[str] = []
        plugins_patch: dict[str, object] = {}
        if policy.entry_present:
            plugins_patch["entries"] = {"openclaw-weixin": policy.entry}
            replace_paths.extend(["--replace-path", "plugins.entries.openclaw-weixin"])
        else:
            plugins_patch["entries"] = {"openclaw-weixin": None}
        plugins_patch["enabled"] = (
            policy.plugins_enabled if policy.plugins_enabled_present else None
        )
        for key, present, value in (
            ("allow", policy.allow_present, policy.allow),
            ("deny", policy.deny_present, policy.deny),
        ):
            plugins_patch[key] = value if present else None
            if present:
                replace_paths.extend(["--replace-path", f"plugins.{key}"])
        patch = {"plugins": plugins_patch}

        result = self._run(
            openclaw_cmd + ["config", "patch", "--stdin", *replace_paths],
            input=json.dumps(patch),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            env=env,
        )
        if result.returncode == 0:
            return True
        self.log.error(
            f"插件已更新，但无法恢复用户的插件启用策略: {(result.stderr or result.stdout).strip()}"
        )
        return False

    def _same_version_weixin_requires_full_backup(self) -> bool:
        plugin_dir = self._find_bundled_weixin_plugin()
        if plugin_dir is None:
            return False
        state_dir = Path.home() / ".openclaw"
        existing = state_dir / "extensions" / "openclaw-weixin"
        policy = self._read_weixin_plugin_policy(state_dir)
        self._weixin_policy_snapshot = policy
        if policy is None or not self._weixin_payload_matches(plugin_dir, existing):
            return True
        try:
            payload = self._inspect_weixin_plugin()
        except Exception as error:
            self.log.info(f"  无法确认微信插件官方注册状态，将使用完整备份: {error}")
            return True
        self._weixin_registration_verified = self._weixin_registration_matches(
            payload, existing, plugin_dir
        )
        return not self._weixin_registration_verified

    def _weixin_cli_context(self, state_dir: Path) -> tuple[list[str], dict[str, str]] | None:
        openclaw_cmd = self._find_openclaw_cmd()
        if not openclaw_cmd:
            self.log.error("未找到 openclaw 命令，无法安装插件")
            return None
        env = self._get_env()
        cache_dir = state_dir / "compile-cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        env["NODE_COMPILE_CACHE"] = str(cache_dir)
        env["OPENCLAW_STATE_DIR"] = str(state_dir)
        return openclaw_cmd, env

    def _search_plugin_is_installed_locally(self, state_dir: Path, provider: str) -> bool:
        plugin_id, package_name = _SEARCH_PLUGINS[provider]
        projects_dir = state_dir / "npm" / "projects"
        if not projects_dir.is_dir():
            return False
        try:
            packages = projects_dir.glob(f"*/node_modules/{package_name}/package.json")
            for package_path in packages:
                plugin_dir = package_path.parent
                manifest_path = plugin_dir / "openclaw.plugin.json"
                package = json.loads(package_path.read_text(encoding="utf-8"))
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                openclaw_metadata = package.get("openclaw", {})
                extensions = openclaw_metadata.get("runtimeExtensions") or openclaw_metadata.get(
                    "extensions", []
                )
                if (
                    package.get("name") == package_name
                    and package.get("version") == OPENCLAW_TARGET_VERSION
                    and manifest.get("id") == plugin_id
                    and provider in manifest.get("contracts", {}).get("webSearchProviders", [])
                    and isinstance(extensions, list)
                    and extensions
                    and all((plugin_dir / str(path)).is_file() for path in extensions)
                    and (
                        self._desktop_runtime_root is None
                        or (
                            (plugin_dir / "node_modules" / "openclaw").is_dir()
                            and os.path.samefile(
                                plugin_dir / "node_modules" / "openclaw",
                                self._desktop_runtime_root / "node_modules" / "openclaw",
                            )
                        )
                    )
                ):
                    return True
        except (OSError, TypeError, ValueError, json.JSONDecodeError):
            return False
        return False

    def _parallel_plugin_is_installed_locally(self, state_dir: Path) -> bool:
        return self._search_plugin_is_installed_locally(state_dir, _PARALLEL_FREE_PROVIDER)

    @staticmethod
    def _create_process_lifetime_job(process: subprocess.Popen) -> _WindowsKillOnCloseJob:
        return _WindowsKillOnCloseJob.attach(process)

    def _terminate_process_tree(
        self,
        process: subprocess.Popen,
        job: _WindowsKillOnCloseJob | None,
    ) -> None:
        if job is not None:
            job.close()
        if process.poll() is None:
            if os.name == "nt":
                self._run(
                    ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
            else:
                process.kill()
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)

    def _local_model_provider_is_current(self, state_dir: Path) -> bool:
        plugin = state_dir / "extensions" / _LOCAL_MODEL_PLUGIN_ID
        if not plugin.exists():
            return False
        try:
            package = json.loads((plugin / "package.json").read_text(encoding="utf-8"))
            manifest = json.loads((plugin / "openclaw.plugin.json").read_text(encoding="utf-8"))
            return (
                package.get("name") == _LOCAL_MODEL_PLUGIN_PACKAGE
                and package.get("version") == _LOCAL_MODEL_PLUGIN_VERSION
                and manifest.get("id") == _LOCAL_MODEL_PLUGIN_ID
                and _LOCAL_MODEL_PLUGIN_ID in manifest.get("providers", [])
                and hashlib.sha256((plugin / "dist" / "index.js").read_bytes()).hexdigest()
                == _LOCAL_MODEL_PLUGIN_SHA256
            )
        except (OSError, ValueError, TypeError) as error:
            self.log.error(f"Could not verify the local model provider: {error}")
            return False

    def install_local_model_provider(self) -> bool:
        """Prepare the reviewed official provider, never model weights or model selection."""
        state_dir = Path.home() / ".openclaw"
        config_path = state_dir / "openclaw.json"
        try:
            config = json.loads(config_path.read_text(encoding="utf-8"))
            plugins = config.get("plugins", {})
            if (
                plugins.get("enabled") is False
                or _LOCAL_MODEL_PLUGIN_ID in plugins.get("deny", [])
                or plugins.get("entries", {}).get(_LOCAL_MODEL_PLUGIN_ID, {}).get("enabled")
                is False
            ):
                self.log.info("Preserving the user's disabled local provider policy")
                return True
            current = self._local_model_provider_is_current(state_dir)
            enabled = (
                plugins.get("entries", {}).get(_LOCAL_MODEL_PLUGIN_ID, {}).get("enabled") is True
            )
            allowed = not plugins.get("allow") or _LOCAL_MODEL_PLUGIN_ID in plugins["allow"]
            if current and enabled and allowed:
                self.log.info("The official local model provider is already ready")
                return True
            if not current and (state_dir / "extensions" / _LOCAL_MODEL_PLUGIN_ID).exists():
                self.log.error(
                    "The installed llama.cpp provider is not the pinned supported package. Review or remove that provider before updating."
                )
                return False
            context = self._weixin_cli_context(state_dir)
            installation = self._detect_openclaw_installation()
            preload = DEFAULT_DESKTOP_DIR / "resources" / "openclaw-fs-safe-compat.mjs"
            if context is None or installation is None or not preload.is_file():
                self.log.error(
                    "The OpenClaw runtime or filesystem compatibility preload is unavailable"
                )
                return False
            command, env = context
            env["MICROCLAW_FS_SAFE_COMPAT"] = "1"
            env["MICROCLAW_OPENCLAW_PACKAGE_DIR"] = str(installation.package_dir)
            env["NODE_OPTIONS"] = (
                env.get("NODE_OPTIONS", "") + f' --import "{preload.as_uri()}"'
            ).strip()
            if not current:
                result = self._run(
                    command
                    + [
                        "plugins",
                        "install",
                        f"clawhub:{_LOCAL_MODEL_PLUGIN_PACKAGE}@{_LOCAL_MODEL_PLUGIN_VERSION}",
                        "--accept-capabilities",
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=300,
                    env=env,
                )
                if result.returncode != 0:
                    self.log.error(
                        f"Local provider installation failed: {(result.stderr or result.stdout).strip()}"
                    )
                    return False
                if not self._local_model_provider_is_current(state_dir):
                    self.log.error(
                        "The installed local provider does not match the supported official source"
                    )
                    return False
            result = self._run(
                command + ["plugins", "enable", _LOCAL_MODEL_PLUGIN_ID, "--accept-capabilities"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
                env=env,
            )
            if result.returncode != 0:
                self.log.error(
                    f"Local provider enablement failed: {(result.stderr or result.stdout).strip()}"
                )
                return False
            after = json.loads(config_path.read_text(encoding="utf-8"))
            if after.get("agents") != config.get("agents") or after.get("models") != config.get(
                "models"
            ):
                self.log.error(
                    "Local provider preparation unexpectedly changed model selection; installation stopped"
                )
                return False
            if (
                after.get("plugins", {})
                .get("entries", {})
                .get(_LOCAL_MODEL_PLUGIN_ID, {})
                .get("enabled")
                is not True
            ):
                self.log.error("The official local provider was not enabled")
                return False
            self.log.success("Local provider ready; model weights remain opt-in")
            return True
        except (OSError, ValueError, TypeError, subprocess.TimeoutExpired) as error:
            self.log.error(f"Local provider preparation failed: {error}")
            return False

    def defer_search_provider_plugin(self) -> bool:
        state_dir = Path.home() / ".openclaw"
        config_path = state_dir / "openclaw.json"
        pending_path = state_dir / "microclaw-search-setup.json"
        try:
            config = json.loads(config_path.read_text(encoding="utf-8"))
            if not isinstance(config, dict):
                raise ValueError("configuration root must be an object")
            search = _search_config_object(
                _search_config_object(_search_config_object(config, "tools"), "web"),
                "search",
            )
            provider = search.get("provider")
            if provider is not None and not isinstance(provider, str):
                raise ValueError("search.provider must be a string")
            if provider not in _SEARCH_PLUGINS or search.get("enabled") is False:
                return True
            plugin_id, _package_name = _SEARCH_PLUGINS[provider]
            _search_config_object(config, "plugins")
            plugins = config.setdefault("plugins", {})
            _search_config_object(plugins, "entries")
            entries = plugins.setdefault("entries", {})
            _search_config_object(entries, plugin_id)
            if "allow" in plugins and not isinstance(plugins["allow"], list):
                raise ValueError("plugins.allow must be a list")
            if _search_plugin_disabled(plugins, plugin_id):
                self.log.warn(f"  {plugin_id} web search plugin is disabled; preserving settings")
                return True
            installed = (
                self._parallel_plugin_is_installed_locally(state_dir)
                if provider == _PARALLEL_FREE_PROVIDER
                else self._search_plugin_is_installed_locally(state_dir, provider)
            )
            if installed:
                self.log.info(f"  {plugin_id} web search plugin is already installed")
                return True
            suspended_search = {**search, "enabled": False}
            suspended_search.pop("provider", None)
            pending = {
                "schemaVersion": 1,
                "search": search,
                "suspendedSearch": suspended_search,
                "pluginEntry": entries.pop(plugin_id, {}),
            }
            if isinstance(plugins.get("allow"), list):
                plugins["allow"] = [allowed for allowed in plugins["allow"] if allowed != plugin_id]
            config["tools"]["web"]["search"] = suspended_search
            temporary = pending_path.with_suffix(".json.tmp")
            temporary.write_text(json.dumps(pending, indent=2), encoding="utf-8")
            os.replace(temporary, pending_path)
            temporary = config_path.with_suffix(".json.tmp")
            temporary.write_text(json.dumps(config, indent=2), encoding="utf-8")
            os.replace(temporary, config_path)
            self.log.info("  Web search will be installed silently after the desktop is ready")
            return True
        except (OSError, ValueError, TypeError) as error:
            self.log.error(f"Could not defer web search setup: {error}")
            return False

    def install_search_provider_plugin(self) -> bool:
        """Install the keyless Parallel provider selected by a fresh install."""
        state_dir = Path.home() / ".openclaw"
        config_path = state_dir / "openclaw.json"
        try:
            config = json.loads(config_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            self.log.error(f"Could not read web search configuration: {error}")
            return False
        provider = config.get("tools", {}).get("web", {}).get("search", {}).get("provider")
        if provider != _PARALLEL_FREE_PROVIDER:
            self.log.info(
                f"  Web search provider is {provider or 'not configured'}; no plugin needed"
            )
            return True

        plugin_entry = config.get("plugins", {}).get("entries", {}).get(_PARALLEL_PLUGIN_ID)
        if (
            isinstance(plugin_entry, dict)
            and plugin_entry.get("enabled") is True
            and self._parallel_plugin_is_installed_locally(state_dir)
        ):
            self.log.info("  Parallel web search plugin is already installed")
            return True

        cli_context = self._weixin_cli_context(state_dir)
        if cli_context is None:
            return False
        openclaw_cmd, env = cli_context

        self.log.step("Installing Parallel web search plugin…")
        registries = self._npm_registry_attempts()
        successful_registry = getattr(self, "_successful_npm_registry", None)
        if successful_registry:
            successful_registry = normalize_npm_registry(successful_registry)
        registries.sort(key=lambda registry: registry != successful_registry)
        for registry in registries:
            self.log.info(f"  Parallel npm registry attempt: {registry}")
            try:
                result = self._run(
                    openclaw_cmd + ["plugins", "install", "--force", _PARALLEL_PLUGIN_SPEC],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=300,
                    env=self._npm_registry_env(registry, env),
                )
            except subprocess.TimeoutExpired as error:
                self.log.warn(f"Parallel plugin download timed out via {registry}: {error}")
                continue
            except OSError as error:
                self.log.error(f"Parallel web search plugin install failed: {error}")
                return False
            if result.returncode == 0:
                if (
                    self._desktop_runtime_root is not None
                    and not self._parallel_plugin_is_installed_locally(state_dir)
                ):
                    self.log.error("Parallel plugin is not linked to the desktop OpenClaw runtime")
                    return False
                self.log.success("Parallel-free web search is ready")
                self._successful_npm_registry = registry
                return True
            detail = result.stderr.strip() or result.stdout.strip()
            if not _RETRYABLE_NPM_REGISTRY_ERROR.search(detail):
                self.log.error(f"Parallel web search plugin install failed: {detail}")
                return False
            self.log.warn(f"Parallel npm registry failure via {registry}: {detail[-1500:]}")
        self.log.error(
            "Parallel web search plugin install failed through every configured npm registry"
        )
        return False

    def install_weixin_plugin(self) -> bool:
        """Reconcile the bundled openclaw-weixin plugin through OpenClaw."""
        self.log.step("正在安装插件…")

        plugin_dir = self._find_bundled_weixin_plugin()
        if not plugin_dir:
            self.log.error(
                "未找到插件安装包；从源码运行时请先运行 build.ps1 生成 dist/openclaw-weixin"
            )
            return False

        state_dir = Path.home() / ".openclaw"
        existing = state_dir / "extensions" / "openclaw-weixin"
        prior_policy = getattr(self, "_weixin_policy_snapshot", None)
        if self._weixin_registration_verified and prior_policy is not None:
            self.log.info("  微信插件已是内置版本且官方注册完整，跳过重复安装")
            return True

        cli_context = self._weixin_cli_context(state_dir)
        if cli_context is None:
            return False
        openclaw_cmd, env = cli_context
        if getattr(self, "_weixin_policy_restore_pending", False):
            if prior_policy is None:
                self.log.error("插件策略恢复状态丢失，无法安全重试")
                return False
            if not self._restore_weixin_plugin_policy(openclaw_cmd, env, prior_policy):
                return False
            self._weixin_policy_restore_pending = False
            self._weixin_registration_verified = True
            self.log.success("用户插件策略恢复成功")
            return True

        payload_matches = self._weixin_payload_matches(plugin_dir, existing)
        if prior_policy is None:
            prior_policy = self._read_weixin_plugin_policy(state_dir)
            self._weixin_policy_snapshot = prior_policy
        registration_matches = False
        if payload_matches:
            try:
                registration_matches = self._weixin_registration_matches(
                    self._inspect_weixin_plugin(),
                    existing,
                    plugin_dir,
                )
            except Exception as error:
                self.log.info(f"  微信插件官方注册检查失败，将重新安装: {error}")
        if payload_matches and registration_matches and prior_policy is not None:
            self._weixin_registration_verified = True
            self.log.info("  微信插件已是内置版本且官方注册完整，跳过重复安装")
            return True
        if payload_matches and prior_policy is not None and prior_policy.entry_present:
            self.log.info("  微信插件官方注册记录缺失，将由 OpenClaw 修复")
        elif payload_matches:
            self.log.info("  微信插件配置记录缺失，将由 OpenClaw 修复")

        if prior_policy is None:
            self.log.error("无法读取现有插件策略，拒绝执行可能覆盖用户配置的插件安装")
            return False
        transaction = getattr(self, "_openclaw_transaction", None)
        if transaction is not None and transaction.manifest.backup_mode != UpgradeBackupMode.FULL:
            self.log.error(
                "微信插件状态在安装期间发生变化；轻量事务不会执行强制覆盖，请重新运行安装器"
            )
            return False

        proc: subprocess.Popen | None = None
        job: _WindowsKillOnCloseJob | None = None
        try:
            proc = subprocess.Popen(
                openclaw_cmd + ["plugins", "install", "--force", str(plugin_dir)],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=env,
                creationflags=_CREATE_NO_WINDOW | _CREATE_SUSPENDED,
            )
            job = self._create_process_lifetime_job(proc)
            job.resume(proc)
            output, _ = proc.communicate(timeout=120)
            for line in output.splitlines():
                stripped = line.rstrip()
                if stripped:
                    self.log.info(f"  plugin: {stripped}")

            if proc.returncode == 0:
                self._weixin_policy_restore_pending = True
                if not self._restore_weixin_plugin_policy(openclaw_cmd, env, prior_policy):
                    return False
                self._weixin_policy_restore_pending = False
                self._weixin_registration_verified = True
                self.log.success("插件安装成功")
                return True
            self.log.error(f"插件安装失败 (exit {proc.returncode})")
            return False
        except subprocess.TimeoutExpired:
            if proc is not None:
                self._terminate_process_tree(proc, job)
            self.log.error("插件安装超时")
            return False
        except Exception as e:
            if proc is not None and proc.poll() is None:
                self._terminate_process_tree(proc, job)
            self.log.error(f"插件安装失败: {e}")
            return False
        finally:
            if job is not None:
                job.close()

    def install_uninstaller_bundle(self) -> bool:
        """Persist a verified uninstaller before exposing Windows entry points."""
        if self._uninstaller_install_is_current():
            self.log.info("卸载程序与当前安装包一致，跳过发布")
            return True
        try:
            app_dir = Path(__file__).resolve().parent.parent
            source = resolve_uninstaller_bundle(
                frozen=getattr(sys, "frozen", False),
                executable=Path(sys.executable),
                app_dir=app_dir,
            )
            destination = Path.home() / ".openclaw"
            if self._bundled_upgrade is not None:
                for name in ("MicroClawInstaller.exe", "_internal"):
                    if not any(
                        o["kind"] == "uninstaller" and o["name"] == name
                        for o in self._bundled_upgrade.data["operations"]
                    ):
                        self._bundled_upgrade.replace("uninstaller", name, None)
            persisted = publish_uninstaller_bundle(
                source,
                destination,
                self._check_persisted_uninstaller,
                cleanup_error_handler=self.log.warn,
            )
            self.log.success(f"卸载程序已安装: {persisted}")
            return True
        except UninstallerBundleError as error:
            self.log.error(f"安装卸载程序失败: {error}")
            return False

    def _check_persisted_uninstaller(self, executable: Path) -> None:
        try:
            result = self._run(
                [str(executable), "--check-uninstaller"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
            )
        except subprocess.TimeoutExpired as error:
            raise UninstallerBundleError("Persisted uninstaller startup check timed out") from error
        except OSError as error:
            raise UninstallerBundleError(
                f"Persisted uninstaller startup check could not launch: {error}"
            ) from error

        if result.returncode != 0:
            detail = (result.stderr or result.stdout or "unknown runtime error").strip()
            raise UninstallerBundleError(
                f"Persisted uninstaller startup check failed ({result.returncode}): {detail}"
            )

    def create_desktop_shortcut(self) -> bool:
        """Create app shortcuts and required uninstall registration."""
        if self._entry_points_are_current():
            self.log.info("应用快捷方式和卸载注册信息已是最新，跳过创建")
            return True
        self.log.step("Creating desktop shortcut…")

        desktop = self._get_desktop_path()
        desktop_exe = self._find_desktop_exe()
        self._remove_legacy_uninstall_shortcuts(desktop)

        if desktop_exe:
            self._create_lnk_shortcut(desktop, desktop_exe)
            self._create_start_menu_shortcut(desktop_exe)
        else:
            self.log.info("桌面客户端未安装，创建浏览器快捷方式作为备选")
            self._create_url_shortcut(desktop)

        return self._register_installed_app(desktop_exe)

    def _remove_legacy_uninstall_shortcuts(self, desktop: Path) -> None:
        """Remove obsolete desktop uninstall shortcuts from earlier installs."""
        for name in ("Uninstall MicroClaw.lnk", "卸载 MicroClaw.lnk"):
            try:
                (desktop / name).unlink(missing_ok=True)
            except OSError as error:
                self.log.warn(f"无法删除旧的桌面卸载快捷方式 {name}: {error}")

    def _get_desktop_path(self) -> Path:
        """Resolve the user's Desktop folder path."""
        # Always prefer the registry value — it reflects the actual Desktop
        # location even when the folder has been redirected (e.g. OneDrive,
        # Chinese Windows, or custom shell folder paths).
        try:
            import winreg

            key = winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
            )
            desktop_val, _ = winreg.QueryValueEx(key, "Desktop")
            winreg.CloseKey(key)
            desktop = Path(os.path.expandvars(desktop_val))
            if desktop.exists():
                return desktop
        except Exception:
            pass
        return Path.home() / "Desktop"

    def _create_lnk_shortcut(self, desktop: Path, target_exe: Path) -> bool:
        """Create a proper .lnk shortcut to the Electron app via PowerShell."""
        shortcut_path = desktop / "MicroClawDesktop.lnk"
        # Remove stale .url shortcut if exists
        stale_url = desktop / "OpenClaw.url"
        stale_url.unlink(missing_ok=True)
        stale_lnk = desktop / "OpenClaw.lnk"
        stale_lnk.unlink(missing_ok=True)

        try:
            # Find icon
            ico_path = self._resolve_icon()
            ico_arg = ""
            if ico_path:
                ico_arg = f'$s.IconLocation = "{ico_path},0";'

            ps_script = (
                f"$ws = New-Object -ComObject WScript.Shell;"
                f'$s = $ws.CreateShortcut("{shortcut_path}");'
                f'$s.TargetPath = "{target_exe}";'
                f'$s.WorkingDirectory = "{target_exe.parent}";'
                f'$s.Description = "MicroClawDesktop";'
                f"{ico_arg}"
                f"$s.Save()"
            )
            # Use -EncodedCommand to avoid encoding/escaping issues with
            # non-ASCII characters (e.g. Chinese Desktop folder names) and
            # spaces in paths.
            import base64

            encoded = base64.b64encode(ps_script.encode("utf-16-le")).decode("ascii")
            self._run(
                ["powershell", "-NoProfile", "-EncodedCommand", encoded],
                capture_output=True,
                timeout=15,
            )

            if shortcut_path.exists():
                self.log.success(f"Desktop shortcut created: {shortcut_path}")

                def _rollback_shortcut(p=str(shortcut_path)):
                    try:
                        Path(p).unlink(missing_ok=True)
                    except Exception:
                        pass

                self._register_rollback("删除桌面快捷方式", _rollback_shortcut)
                return True

            self.log.warn("PowerShell shortcut creation returned but .lnk not found")
            return self._create_url_shortcut(desktop)

        except Exception as e:
            self.log.warn(f"LNK shortcut failed ({e}), falling back to URL shortcut")
            return self._create_url_shortcut(desktop)

    def _create_url_shortcut(self, desktop: Path) -> bool:
        """Fallback: create a .url shortcut to the gateway dashboard."""
        port = self.cfg.get("gateway.port", 18789)

        import json

        config_path = Path.home() / ".openclaw" / "openclaw.json"
        token = ""
        try:
            cfg_data = json.loads(config_path.read_text(encoding="utf-8"))
            token = cfg_data.get("gateway", {}).get("auth", {}).get("token", "")
        except Exception:
            pass

        url = f"http://127.0.0.1:{port}/"
        if token:
            url += f"#token={token}"

        shortcut_path = desktop / "MicroClawDesktop.url"
        try:
            content = f"[InternetShortcut]\nURL={url}\nIconIndex=0\n"
            ico_path = self._resolve_icon()
            if ico_path:
                content = f"[InternetShortcut]\nURL={url}\nIconFile={ico_path}\nIconIndex=0\n"
            shortcut_path.write_text(content, encoding="utf-8")
            self.log.success(f"Desktop shortcut created: {shortcut_path}")

            def _rollback_shortcut(p=str(shortcut_path)):
                try:
                    Path(p).unlink(missing_ok=True)
                except Exception:
                    pass

            self._register_rollback("删除桌面快捷方式", _rollback_shortcut)
            return True
        except Exception as e:
            self.log.warn(f"Could not create desktop shortcut: {e}")
            return False

    def _get_start_menu_path(self) -> Path:
        """Resolve the user's Start Menu > Programs folder.

        Windows Search indexes shortcuts placed here (not the Desktop), so a
        Start Menu .lnk is what makes the app show up when the user types its
        name into the search box.
        """
        try:
            import winreg

            key = winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
            )
            programs_val, _ = winreg.QueryValueEx(key, "Programs")
            winreg.CloseKey(key)
            programs = Path(os.path.expandvars(programs_val))
            if programs.exists():
                return programs
        except Exception:
            pass
        appdata = os.environ.get("APPDATA", str(Path.home() / "AppData" / "Roaming"))
        return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs"

    def _create_start_menu_shortcut(self, target_exe: Path) -> bool:
        """Create a Start Menu shortcut so the app is findable via Windows Search."""
        programs = self._get_start_menu_path()
        try:
            programs.mkdir(parents=True, exist_ok=True)
        except Exception as e:
            self.log.warn(f"无法创建开始菜单目录: {e}")
            return False

        # Named "MicroClaw" (not "...Desktop") so searching "MicroClaw" matches.
        shortcut_path = programs / "MicroClaw.lnk"

        try:
            ico_path = self._resolve_icon()
            ico_arg = ""
            if ico_path:
                ico_arg = f'$s.IconLocation = "{ico_path},0";'

            ps_script = (
                f"$ws = New-Object -ComObject WScript.Shell;"
                f'$s = $ws.CreateShortcut("{shortcut_path}");'
                f'$s.TargetPath = "{target_exe}";'
                f'$s.WorkingDirectory = "{target_exe.parent}";'
                f'$s.Description = "MicroClaw";'
                f"{ico_arg}"
                f"$s.Save()"
            )
            import base64

            encoded = base64.b64encode(ps_script.encode("utf-16-le")).decode("ascii")
            self._run(
                ["powershell", "-NoProfile", "-EncodedCommand", encoded],
                capture_output=True,
                timeout=15,
            )

            if shortcut_path.exists():
                self.log.success(f"开始菜单快捷方式已创建: {shortcut_path}")

                def _rollback_start_menu(p=str(shortcut_path)):
                    try:
                        Path(p).unlink(missing_ok=True)
                    except Exception:
                        pass

                self._register_rollback("删除开始菜单快捷方式", _rollback_start_menu)
                return True

            self.log.warn("开始菜单快捷方式创建失败: .lnk 未找到")
            return False
        except Exception as e:
            self.log.warn(f"创建开始菜单快捷方式异常: {e}")
            return False

    _UNINSTALL_REG_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\MicroClaw"

    def _register_installed_app(self, target_exe: Path | None) -> bool:
        """Register MicroClaw in HKCU Uninstall so it appears in Installed apps.

        Settings > Apps > Installed apps (and Add/Remove Programs) enumerate the
        Uninstall registry keys.  Writing one here also lets the user uninstall
        from the standard Windows UI.
        """
        openclaw_dir = Path.home() / ".openclaw"
        installer_dest = openclaw_dir / "MicroClawInstaller.exe"
        try:
            validate_uninstaller_bundle(openclaw_dir)
        except UninstallerBundleError as error:
            self.log.error(f"无法注册“已安装的应用”: {error}")
            return False
        uninstall_exe = installer_dest

        install_location = DEFAULT_DESKTOP_DIR
        ico_path = self._resolve_icon()
        display_icon = str(ico_path) if ico_path else (str(target_exe) if target_exe else "")

        try:
            import winreg

            key = winreg.CreateKeyEx(
                winreg.HKEY_CURRENT_USER, self._UNINSTALL_REG_KEY, 0, winreg.KEY_WRITE
            )
            try:
                winreg.SetValueEx(key, "DisplayName", 0, winreg.REG_SZ, "MicroClaw")
                winreg.SetValueEx(key, "DisplayVersion", 0, winreg.REG_SZ, OPENCLAW_TARGET_VERSION)
                winreg.SetValueEx(key, "Publisher", 0, winreg.REG_SZ, "MicroClaw")
                winreg.SetValueEx(key, "InstallLocation", 0, winreg.REG_SZ, str(install_location))
                if display_icon:
                    winreg.SetValueEx(key, "DisplayIcon", 0, winreg.REG_SZ, display_icon)
                winreg.SetValueEx(
                    key,
                    "UninstallString",
                    0,
                    winreg.REG_SZ,
                    f'"{uninstall_exe}" --uninstall',
                )
                winreg.SetValueEx(
                    key,
                    "QuietUninstallString",
                    0,
                    winreg.REG_SZ,
                    f'"{uninstall_exe}" --uninstall',
                )
                winreg.SetValueEx(key, "NoModify", 0, winreg.REG_DWORD, 1)
                winreg.SetValueEx(key, "NoRepair", 0, winreg.REG_DWORD, 1)
            finally:
                winreg.CloseKey(key)

            self.log.success("已在“已安装的应用”中注册 MicroClaw")

            def _rollback_reg(sub=self._UNINSTALL_REG_KEY):
                try:
                    import winreg as _wr

                    _wr.DeleteKey(_wr.HKEY_CURRENT_USER, sub)
                except Exception:
                    pass

            self._register_rollback("删除“已安装的应用”注册项", _rollback_reg)
            return True
        except Exception as e:
            self.log.warn(f"注册“已安装的应用”失败: {e}")
            return False

    # ────────────────────── Uninstall ──────────────────────

    def _uninstall_stop_daemon(self) -> None:
        """Stop the openclaw daemon (scheduled task)."""
        self.log.step("停止守护进程…")

        # Fast path: check if the scheduled task even exists before invoking
        # the slow openclaw CLI (which takes 20-80s to cold-start via Node.js).
        try:
            r = self._run(
                ["schtasks", "/Query", "/TN", "OpenClaw Gateway"],
                capture_output=True,
                text=True,
                timeout=10,
            )
            if r.returncode != 0:
                self.log.info("  守护进程未安装，跳过")
                return
        except Exception:
            self.log.info("  守护进程未安装，跳过")
            return

        # Task exists — stop and unregister it directly via schtasks
        try:
            self._run(
                ["schtasks", "/End", "/TN", "OpenClaw Gateway"],
                capture_output=True,
                timeout=10,
            )
            self.log.info("  已停止守护进程任务")
        except Exception:
            pass
        try:
            self._run(
                ["schtasks", "/Delete", "/TN", "OpenClaw Gateway", "/F"],
                capture_output=True,
                timeout=10,
            )
            self.log.info("  已删除守护进程任务")
        except Exception:
            pass

    @staticmethod
    def _clean_gateway_lock_files(log=None) -> int:
        """Remove stale gateway lock files from %LOCALAPPDATA%/Temp/openclaw/.

        OpenClaw stores gateway locks at:
          <LOCALAPPDATA>/Temp/openclaw/gateway.<hash>.lock
        These locks persist after a force-kill and block the next gateway start.
        Returns the number of lock files removed.
        """
        import glob

        lock_dir = Path(os.environ.get("LOCALAPPDATA", "")) / "Temp" / "openclaw"
        removed = 0
        for lock_file in glob.glob(str(lock_dir / "gateway.*.lock")):
            try:
                Path(lock_file).unlink()
                removed += 1
                if log:
                    log.info(f"  已删除锁文件 {Path(lock_file).name}")
            except Exception:
                pass
        return removed

    def _uninstall_stop_gateway(self) -> None:
        """Stop the openclaw gateway process."""
        self.log.step("停止网关服务…")
        # Kill node.exe processes running the gateway directly — much faster
        # than invoking `openclaw gateway stop` which cold-starts Node.js CLI.
        try:
            r = self._run(
                ["taskkill", "/F", "/IM", "node.exe", "/T"],
                capture_output=True,
                text=True,
                timeout=10,
            )
            if r.returncode == 0:
                self.log.info("  已终止 node.exe 进程")
                time.sleep(2)
            else:
                self.log.info("  node.exe 未运行")
        except Exception:
            self.log.info("  node.exe 未运行")
        # Always clean stale lock files (they survive force-kill)
        self._clean_gateway_lock_files(self.log)

    def _uninstall_kill_desktop(self) -> None:
        """Kill desktop client processes."""
        self.log.step("关闭桌面客户端…")
        for exe in ("MicroClawDesktop.exe", "OpenClaw.exe"):
            try:
                r = self._run(
                    ["taskkill", "/F", "/IM", exe], capture_output=True, text=True, timeout=10
                )
                if r.returncode == 0:
                    self.log.info(f"  已终止 {exe}")
                else:
                    self.log.info(f"  {exe} 未运行")
            except Exception:
                self.log.info(f"  {exe} 未运行")
        time.sleep(1)

    def _uninstall_npm(self) -> None:
        """Uninstall openclaw from system-level npm global (if any).

        The managed .openclaw-node is deleted entirely by _uninstall_clean_node,
        but a system Node.js (e.g. C:\\Program Files\\nodejs) may also have
        openclaw installed globally.  Clean that up too.
        """
        self.log.step("清理系统全局 openclaw…")

        # 1. Try system npm (not our managed one — that gets rmtree'd later)
        system_npm = None
        for candidate in [
            Path("C:/Program Files/nodejs/npm.cmd"),
            Path("C:/Program Files (x86)/nodejs/npm.cmd"),
        ]:
            if candidate.exists():
                system_npm = str(candidate)
                break
        if not system_npm:
            # Search PATH but skip our managed dir
            for p in os.environ.get("PATH", "").split(os.pathsep):
                npm_cmd = Path(p) / "npm.cmd"
                if npm_cmd.exists() and str(self.node_dir) not in str(npm_cmd):
                    system_npm = str(npm_cmd)
                    break

        if system_npm:
            try:
                r = self._run(
                    [system_npm, "uninstall", "-g", "openclaw"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=30,
                )
                if r.returncode == 0:
                    self.log.info(f"  已从系统 npm 卸载 openclaw ({system_npm})")
                else:
                    self.log.info("  系统 npm 无全局 openclaw")
            except Exception:
                self.log.info("  系统 npm uninstall 跳过")
        else:
            self.log.info("  未找到系统 npm")

        # 2. Direct cleanup: remove openclaw files from %APPDATA%\npm
        npm_global = Path(os.environ.get("APPDATA", "")) / "npm"
        if npm_global.exists():
            # Remove openclaw shims
            for name in ("openclaw", "openclaw.cmd", "openclaw.ps1"):
                p = npm_global / name
                if p.exists():
                    try:
                        p.unlink()
                        self.log.info(f"  已删除 {p}")
                    except Exception:
                        pass
            # Remove openclaw package dir
            pkg_dir = npm_global / "node_modules" / "openclaw"
            if pkg_dir.exists():
                shutil.rmtree(pkg_dir, ignore_errors=True)
                self.log.info(f"  已删除 {pkg_dir}")

    def _uninstall_clean_node(self) -> None:
        """Uninstall Node.js and clean PATH — but only if MicroClaw installed it.

        A user may have installed Node.js themselves before installing
        MicroClaw (e.g. for the build, via winget, nvm, or the official
        installer).  Uninstalling MicroClaw must NOT remove their Node.

        Logic:
          * Legacy ``~/.openclaw-node`` (zip-extracted by earlier builds) is
            unambiguously ours — always cleaned up.
          * ``self.node_dir`` (e.g. ``C:\\Program Files\\nodejs``) is only
            touched if the ``~/.openclaw/.node-installed-by-microclaw``
            marker file is present and records that exact path.
          * Without the marker, MSI uninstall is skipped entirely.
        """
        self.log.step("清理 Node 环境…")

        owned_path = self._node_install_owned_by_microclaw()
        if owned_path is None:
            self.log.info("  未发现 MicroClaw 安装 Node 的标记 — 保留用户自带的 Node.js")

        # Step 1: MSI uninstall — only for the Node we installed ourselves.
        if owned_path is not None:
            self._msi_uninstall_node(owned_path)

        # Step 2: Remove residual files.
        #   - Legacy ~/.openclaw-node is always ours.
        #   - self.node_dir is only ours when owned_path matches it.
        candidate_dirs: list[Path] = list(LEGACY_NODE_DIRS)
        if owned_path is not None:
            candidate_dirs.insert(0, owned_path)

        seen: set[str] = set()
        for node_dir in candidate_dirs:
            key = str(node_dir).lower()
            if key in seen:
                continue
            seen.add(key)
            if not node_dir.exists():
                self.log.info(f"  {node_dir} 不存在，跳过")
                continue
            self._remove_from_system_path(str(node_dir))
            self.log.info(f"  从 PATH 中移除 {node_dir}")
            try:
                count = sum(1 for _ in node_dir.rglob("*") if _.is_file())
                self.log.info(f"  正在删除 {count} 个文件…")
            except Exception:
                pass
            # Retry rmtree — Windows may still hold file handles briefly
            # after taskkill returns (especially for node.exe).
            for attempt in range(3):
                shutil.rmtree(node_dir, ignore_errors=True)
                if not node_dir.exists():
                    break
                try:
                    remaining = [p.name for p in node_dir.iterdir()]
                except Exception:
                    remaining = []
                self.log.info(f"  删除重试 {attempt + 1}/3，残留文件: {remaining}")
                time.sleep(2)
            if node_dir.exists():
                self.log.warn(f"  {node_dir} 未完全删除，残留文件将在下次安装时覆盖")
            else:
                self.log.info(f"  已删除 {node_dir}")

        # Clean npm global bin from PATH only if we removed the Node that
        # populated it.  Otherwise leave the user's npm shims alone.
        if owned_path is not None:
            npm_global = Path.home() / "AppData" / "Roaming" / "npm"
            self._remove_from_system_path(str(npm_global))
            self.log.info(f"  从 PATH 中移除 {npm_global}")

        # Broadcast WM_SETTINGCHANGE so Explorer picks up PATH changes
        try:
            import ctypes

            HWND_BROADCAST = 0xFFFF
            WM_SETTINGCHANGE = 0x001A
            ctypes.windll.user32.SendMessageTimeoutW(
                HWND_BROADCAST, WM_SETTINGCHANGE, 0, "Environment", 0x0002, 5000, None
            )
        except Exception:
            pass

    # ── Node ownership marker ──
    #
    # Drop a sentinel file when we install Node ourselves so the uninstaller
    # can distinguish a MicroClaw-managed Node from a user-installed one.

    @staticmethod
    def _node_owner_marker_path() -> Path:
        return Path.home() / ".openclaw" / ".node-installed-by-microclaw"

    def _mark_node_owned_by_microclaw(self, install_dir: Path) -> None:
        """Persist that MicroClaw installed Node.js at *install_dir*."""
        marker = self._node_owner_marker_path()
        try:
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_text(str(install_dir), encoding="utf-8")
            self.log.debug(f"  Recorded Node ownership marker: {marker}")
        except Exception as e:
            self.log.warn(f"  Could not record Node ownership marker: {e}")

    def _node_install_owned_by_microclaw(self) -> Path | None:
        """Return the Node install path MicroClaw owns, or None if not ours.

        Reads the ownership marker written by ``_mark_node_owned_by_microclaw``.
        Returns ``None`` (treat Node as user-installed) when the marker is
        missing or unreadable.
        """
        marker = self._node_owner_marker_path()
        if not marker.exists():
            return None
        try:
            recorded = Path(marker.read_text(encoding="utf-8").strip())
        except Exception as e:
            self.log.warn(f"  Could not read Node ownership marker: {e}")
            return None
        if not recorded:
            return None
        return recorded

    def _msi_uninstall_node(self, owned_path: Path) -> None:
        """Run ``msiexec /x`` for the Node.js MSI MicroClaw installed.

        Inspects both the per-user (HKCU) and per-machine (HKLM) Uninstall
        registry hives and only removes entries whose ``InstallLocation``
        matches *owned_path* (the directory recorded in the ownership
        marker).  This prevents removing a Node install the user did
        themselves and that happens to share the same DisplayName prefix.
        """
        try:
            import winreg
        except Exception:
            return

        try:
            owned_resolved = owned_path.resolve()
        except Exception:
            owned_resolved = owned_path

        def _matches_owned(install_location: str) -> bool:
            if not install_location:
                return False
            try:
                p = Path(install_location.rstrip("\\/")).resolve()
            except Exception:
                p = Path(install_location.rstrip("\\/"))
            return str(p).lower() == str(owned_resolved).lower()

        hives = [
            (winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Uninstall"),
            (
                winreg.HKEY_LOCAL_MACHINE,
                r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
            ),
            (
                winreg.HKEY_LOCAL_MACHINE,
                r"Software\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
            ),
        ]

        product_codes: list[str] = []
        for hive, subkey in hives:
            try:
                key = winreg.OpenKey(hive, subkey)
            except OSError:
                continue
            try:
                idx = 0
                while True:
                    try:
                        name = winreg.EnumKey(key, idx)
                    except OSError:
                        break
                    idx += 1
                    # Product codes look like {GUID}; skip everything else
                    if not (name.startswith("{") and name.endswith("}")):
                        continue
                    try:
                        sub = winreg.OpenKey(key, name)
                        display, _ = winreg.QueryValueEx(sub, "DisplayName")
                        try:
                            install_location, _ = winreg.QueryValueEx(sub, "InstallLocation")
                        except OSError:
                            install_location = ""
                        winreg.CloseKey(sub)
                    except OSError:
                        continue
                    if "node.js" not in str(display).lower():
                        continue
                    # Only target the Node MSI MicroClaw installed.  This
                    # protects user-installed Node from being collateral
                    # damage when MicroClaw is uninstalled.
                    if not _matches_owned(str(install_location)):
                        self.log.info(
                            f"  跳过非 MicroClaw 安装的 Node.js: {display} "
                            f"({install_location or '未知路径'})"
                        )
                        continue
                    product_codes.append(name)
            finally:
                winreg.CloseKey(key)

        for code in product_codes:
            self.log.info(f"  msiexec /x {code} (Node.js)")
            try:
                ps = (
                    f"$p = Start-Process -FilePath msiexec.exe "
                    f"-ArgumentList '/x {code} /qn /norestart' "
                    f"-Verb RunAs -Wait -PassThru -WindowStyle Hidden; "
                    f"exit $p.ExitCode"
                )
                self._run(
                    [
                        "powershell.exe",
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        ps,
                    ],
                    capture_output=True,
                    timeout=300,
                )
            except Exception as e:
                self.log.debug(f"  msi uninstall {code} failed: {e}")

    def _uninstall_clean_git(self) -> None:
        """Remove the managed PortableGit directory (~/.openclaw-git)."""
        self.log.step("清理 Git…")
        git_dir = Path.home() / ".openclaw-git"
        if not git_dir.exists():
            self.log.info(f"  {git_dir} 不存在，跳过")
            return
        for bin_name in ("bin", "cmd", "mingw64/bin"):
            self._remove_from_system_path(str(git_dir / bin_name))
        for _ in range(3):
            shutil.rmtree(git_dir, ignore_errors=True)
            if not git_dir.exists():
                break
            time.sleep(2)
        if git_dir.exists():
            self.log.warn(f"  {git_dir} 未完全删除")
        else:
            self.log.info(f"  已删除 {git_dir}")

    def _uninstall_clean_openclaw_state(self) -> None:
        """Remove the entire ~/.openclaw directory (config, .env, skills, extensions).

        Used by the full one-click uninstall. The older _uninstall_clean_config
        preserves openclaw.json and .env; this stronger variant removes everything
        because we are also removing the Node/OpenClaw runtime.
        """
        self.log.step("清理 OpenClaw 配置…")
        openclaw_dir = Path.home() / ".openclaw"
        if not openclaw_dir.exists():
            self.log.info("  配置目录不存在，跳过")
            return
        # Preserve the uninstaller binary itself (we're running from it)
        # by moving it to %TEMP% before the rmtree.
        # NOTE: onedir PyInstaller needs _internal/ alongside the exe, so we
        # just skip deletion — a lingering ~/.openclaw with only the installer
        # bundle is harmless and will be overwritten on re-install.
        preserved = {
            "MicroClawInstaller.exe",
            "_internal",
            "microclaw.ico",
            "microclaw-uninstall.ico",
        }
        for item in openclaw_dir.iterdir():
            if item.name in preserved:
                continue
            try:
                if item.is_dir():
                    shutil.rmtree(item, ignore_errors=True)
                else:
                    item.unlink()
                self.log.info(f"  删除 {item.name}")
            except Exception as e:
                self.log.warn(f"  无法删除 {item.name}: {e}")

    def _uninstall_clean_official(self) -> None:
        """Remove official OpenClaw desktop app if present."""
        official_dir = Path.home() / "AppData" / "Local" / "Programs" / "OpenClaw"
        if not official_dir.exists():
            self.log.info("  未发现官方 OpenClaw 客户端")
            return
        self.log.step("清理官方 OpenClaw 客户端…")
        uninstaller = official_dir / "Uninstall OpenClaw.exe"
        if uninstaller.exists():
            try:
                self._run([str(uninstaller), "/S"], capture_output=True, timeout=60)
                self.log.success("官方 OpenClaw 卸载程序已执行")
                time.sleep(2)
            except Exception as e:
                self.log.warn(f"官方卸载程序执行失败: {e}")
        runtime_bin = official_dir / "resources" / "runtime" / "bin"
        if runtime_bin.exists():
            self._remove_from_system_path(str(runtime_bin))
        if official_dir.exists():
            shutil.rmtree(official_dir, ignore_errors=True)
            self.log.info(f"  已删除 {official_dir}")

    def _uninstall_clean_desktop(self) -> None:
        """Remove the MicroClaw desktop client directory and app data."""
        self.log.step("删除桌面客户端…")
        install_dir = DEFAULT_DESKTOP_DIR
        if install_dir.exists():
            try:
                count = sum(1 for _ in install_dir.rglob("*") if _.is_file())
                self.log.info(f"  正在删除 {count} 个文件…")
            except Exception:
                pass
            shutil.rmtree(install_dir, ignore_errors=True)
            self.log.info(f"  已删除 {install_dir}")
        else:
            self.log.info(f"  {install_dir} 不存在，跳过")

        # Clean Electron app data (Local Storage, chat history, caches)
        appdata = os.environ.get("APPDATA", "")
        if appdata:
            for name in ("microclaw", "MicroClawDesktop"):
                app_dir = Path(appdata) / name
                if app_dir.exists():
                    shutil.rmtree(app_dir, ignore_errors=True)
                    self.log.info(f"  已删除应用数据 {app_dir}")

    def _uninstall_clean_config(self) -> None:
        """Remove MicroClaw-specific files from ~/.openclaw.

        Preserves openclaw.json and .env so that OpenClaw (installed by
        setup-dependencies.ps1) remains functional after MicroClaw is
        uninstalled.
        """
        self.log.step("清理 MicroClaw 配置…")
        openclaw_dir = Path.home() / ".openclaw"
        if not openclaw_dir.exists():
            self.log.info("  配置目录不存在，跳过")
            return

        # Only remove items that MicroClaw installer created.
        # Keep openclaw.json and .env so OpenClaw CLI still works.
        microclaw_items = [
            "skills",  # managed skills deployed by installer
            "extensions",  # plugins installed via 'openclaw plugins install'
            "compile-cache",  # V8 warmup cache
            "skill_catalog.json",  # MicroClaw skill catalog
            "managed_skill_catalog.json",  # MicroClaw managed skill catalog
            "MicroClawInstaller.exe",  # installer copy for uninstall
            "_internal",  # PyInstaller bundle for uninstall exe
            "microclaw.ico",  # app icon
            "microclaw-uninstall.ico",  # uninstall icon
        ]
        removed = 0
        for name in microclaw_items:
            p = openclaw_dir / name
            if p.exists():
                try:
                    if p.is_dir():
                        shutil.rmtree(p, ignore_errors=True)
                    else:
                        p.unlink()
                    self.log.info(f"  删除 {name}")
                    removed += 1
                except Exception as e:
                    self.log.warn(f"  无法删除 {name}: {e}")

        if removed:
            self.log.info(f"  已清理 {removed} 个 MicroClaw 项目")
        else:
            self.log.info("  无需清理")
        self.log.info("  保留 openclaw.json 和 .env（OpenClaw 依赖仍可使用）")

    def _uninstall_clean_shortcuts(self) -> None:
        """Remove desktop shortcuts."""
        self.log.step("删除快捷方式…")
        desktop = self._get_desktop_path()
        removed = 0
        for name in (
            "MicroClawDesktop.lnk",
            "MicroClawDesktop.url",
            "MicroClaw.lnk",
            "MicroClaw.url",
            "OpenClaw.lnk",
            "OpenClaw.url",
            "Uninstall MicroClaw.lnk",
            "卸载 MicroClaw.lnk",
        ):
            p = desktop / name
            if p.exists():
                p.unlink(missing_ok=True)
                self.log.info(f"  已删除 {p.name}")
                removed += 1
        if removed == 0:
            self.log.info("  未发现快捷方式")

        # Notify Windows Explorer to refresh the desktop so deleted icons disappear
        if removed > 0:
            try:
                import ctypes

                SHCNE_ASSOCCHANGED = 0x08000000
                SHCNF_IDLIST = 0x0000
                ctypes.windll.shell32.SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None)
            except Exception:
                pass

        # Remove Start Menu shortcut (indexed by Windows Search)
        try:
            start_menu_lnk = self._get_start_menu_path() / "MicroClaw.lnk"
            if start_menu_lnk.exists():
                start_menu_lnk.unlink(missing_ok=True)
                self.log.info(f"  已删除 {start_menu_lnk.name}")
        except Exception:
            pass

        # Remove Add/Remove Programs registration
        try:
            import winreg

            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, self._UNINSTALL_REG_KEY)
            self.log.info("  已删除“已安装的应用”注册项")
        except FileNotFoundError:
            pass
        except Exception:
            pass

    def _uninstall_plugins(self) -> None:
        """Uninstall plugins via openclaw CLI before removing files."""
        self.log.step("卸载插件…")
        openclaw_cmd = self._find_openclaw_cmd()
        if not openclaw_cmd:
            self.log.info("  未找到 openclaw 命令，跳过插件卸载")
            return

        env = self._get_env()
        state_dir = Path.home() / ".openclaw"
        env["OPENCLAW_STATE_DIR"] = str(state_dir)

        for plugin_id in ["openclaw-weixin"]:
            ext_dir = state_dir / "extensions" / plugin_id
            if not ext_dir.exists():
                continue
            try:
                proc = subprocess.run(
                    openclaw_cmd + ["plugins", "uninstall", plugin_id],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=60,
                    env=env,
                    creationflags=_CREATE_NO_WINDOW,
                )
                if proc.returncode == 0:
                    self.log.info(f"  插件 {plugin_id} 已卸载")
                else:
                    # CLI uninstall failed — remove directory manually
                    self.log.info(f"  插件 {plugin_id} CLI 卸载失败，手动删除")
                    shutil.rmtree(ext_dir, ignore_errors=True)
            except Exception as e:
                self.log.warn(f"  插件 {plugin_id} 卸载异常: {e}")
                shutil.rmtree(ext_dir, ignore_errors=True)

    def uninstall(self) -> bool:
        """Uninstall MicroClaw (preserves Node.js, Git, and OpenClaw dependencies)."""
        self._uninstall_stop_daemon()
        self._uninstall_stop_gateway()
        self._uninstall_kill_desktop()
        self._uninstall_plugins()
        self._uninstall_clean_official()
        self._uninstall_clean_desktop()
        self._uninstall_clean_config()
        self._uninstall_clean_shortcuts()
        self.log.success("卸载完成")
        return True

    def _resolve_packaged_icon(self, source_name: str, target_name: str) -> Path | None:
        """Find an installer-bundled icon and copy it to ~/.openclaw/."""
        import sys

        target_ico = Path.home() / ".openclaw" / target_name
        if target_ico.exists():
            return target_ico
        candidates = [
            Path(__file__).parent / "assets" / source_name,
            Path(__file__).parent.parent / source_name,
        ]
        if getattr(sys, "frozen", False):
            candidates.insert(0, Path(sys._MEIPASS) / "deployer" / "assets" / source_name)
            candidates.insert(1, Path(sys.executable).parent / "deployer" / "assets" / source_name)
            candidates.insert(2, Path(sys._MEIPASS) / source_name)
            candidates.insert(3, Path(sys.executable).parent / source_name)
        for ico in candidates:
            if ico.exists():
                target_ico.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ico, target_ico)
                return target_ico
        return None

    def _resolve_icon(self) -> Path | None:
        """Prefer the installed app's embedded icon over a separate state file."""
        desktop_exe = self._find_desktop_exe()
        if desktop_exe is not None and desktop_exe.is_file():
            return desktop_exe
        return self._resolve_packaged_icon("microclaw.ico", "microclaw.ico")

    def _resolve_uninstall_icon(self) -> Path | None:
        """Find and ensure the uninstall shortcut icon is in ~/.openclaw/."""
        return self._resolve_packaged_icon("microclaw-uninstall.ico", "microclaw-uninstall.ico")

    def ensure_defender_exclusions(self) -> bool:
        """Add Windows Defender exclusions for all managed directories.

        Real-time AV scanning thousands of JS/EXE files is the primary cause
        of slow plugin installs and gateway startup on Windows.  Runs as a
        standalone step so exclusions are applied regardless of whether Node.js
        was freshly installed or already present.
        """
        self.log.step("正在添加 Windows Defender 排除项…")
        local_appdata = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local")))
        appdata = Path(os.environ.get("APPDATA", str(Path.home() / "AppData" / "Roaming")))
        dirs = [
            self.node_dir,  # ~/.openclaw-node (node + node_modules)
            appdata / "npm" / "node_modules" / "openclaw",
            Path.home() / ".openclaw",  # config, skills, plugins, compile-cache
            Path.home() / ".openclaw-git",  # PortableGit
            Path.home() / ".microclaw",  # Electron desktop client
            local_appdata / "npm-cache",  # npm cache (heavy I/O during install)
            local_appdata / "Temp",  # %TEMP% (npm extracts packages here)
        ]
        normalized = sorted(os.path.normcase(os.path.normpath(str(path))) for path in dirs)
        marker = DEFAULT_DESKTOP_DIR / "install-state" / "defender-exclusions.json"
        try:
            payload = json.loads(marker.read_text(encoding="utf-8"))
            if payload == {"schema": 1, "paths": normalized}:
                self.log.info("  Windows Defender exclusions already configured")
                return True
        except (OSError, json.JSONDecodeError, TypeError):
            pass

        if not self._add_defender_exclusions(dirs):
            return True
        try:
            marker.parent.mkdir(parents=True, exist_ok=True)
            temporary = marker.with_suffix(".tmp")
            temporary.write_text(
                json.dumps({"schema": 1, "paths": normalized}, indent=2) + "\n",
                encoding="utf-8",
            )
            os.replace(temporary, marker)
        except OSError as error:
            self.log.warn(f"  Defender exclusion marker could not be saved: {error}")
        return True

    def _add_defender_exclusions(self, dirs: list[Path]) -> bool:
        """Best-effort: add Windows Defender exclusions for multiple directories.

        Real-time AV scanning thousands of JS/EXE files is the primary cause
        of slow gateway startup on Windows.  Batches all dirs into one
        elevated call to avoid multiple UAC prompts.

        Defender accepts paths that don't exist yet, so no need to filter.
        """
        if not dirs:
            return True

        missing = list(dirs)
        try:
            result = self._run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "@((Get-MpPreference).ExclusionPath) | ConvertTo-Json -Compress",
                ],
                capture_output=True,
                text=True,
                timeout=15,
            )
            if result.returncode == 0:
                parsed = json.loads(result.stdout or "[]")
                current = [parsed] if isinstance(parsed, str) else parsed
                normalized = {
                    os.path.normcase(os.path.normpath(str(path))) for path in current if path
                }
                missing = [
                    path
                    for path in dirs
                    if os.path.normcase(os.path.normpath(str(path))) not in normalized
                ]
        except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError, TypeError):
            pass

        if not missing:
            self.log.info("  Windows Defender exclusions already configured")
            return True

        # Add-MpPreference always requires admin — elevate directly
        safe_paths = ",".join(f"''{str(d).replace(chr(39), chr(39) * 2)}''" for d in missing)
        try:
            result = self._run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    f"Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden "
                    f"-ArgumentList '-NoProfile','-Command',"
                    f"'Add-MpPreference -ExclusionPath {safe_paths}'",
                ],
                capture_output=True,
                timeout=30,
            )
            if result.returncode != 0:
                self.log.warning("  Defender exclusion command did not complete successfully")
                return False
            for d in missing:
                self.log.info(f"  Defender exclusion added: {d}")
            return True
        except Exception as e:
            self.log.warning(f"  Defender 排除项添加失败（需要管理员权限）: {e}")
            self.log.warning(
                "  提示: 手动在 Windows 安全中心 > 病毒防护 > 排除项 中添加上述目录可显著加速安装"
            )
            return False

    def _find_openclaw_cmd(self) -> list[str] | None:
        """Find openclaw executable on Windows.

        Prefer .cmd over bare name to avoid .ps1 execution-policy issues.
        """
        if self._desktop_runtime_root is not None:
            node = DEFAULT_DESKTOP_DIR / "resources" / "node.exe"
            entry = self._desktop_runtime_root / "node_modules" / "openclaw" / "openclaw.mjs"
            return [str(node), str(entry)] if node.is_file() and entry.is_file() else None
        # Prefix used by the most recent install (set by install_openclaw_windows)
        install_prefix = getattr(self, "install_prefix", None)
        # Managed node dir (always check, even if _node_bin not set)
        for search_dir in filter(None, [install_prefix, self._node_bin, self.node_dir]):
            for name in ("openclaw.cmd", "openclaw.exe", "openclaw"):
                p = Path(search_dir) / name
                if p.exists():
                    return [str(p)]
        # npm global
        npm_prefix = Path.home() / "AppData" / "Roaming" / "npm"
        for name in ("openclaw.cmd", "openclaw.exe", "openclaw"):
            p = npm_prefix / name
            if p.exists():
                return [str(p)]
        # System PATH — prefer .cmd to avoid .ps1
        for ext in (".cmd", ".exe", ""):
            found = shutil.which(f"openclaw{ext}")
            if found:
                return [found]
        return None

    # ────────────────────── helpers ──────────────────────

    def _get_env(self) -> dict:
        """Return env dict with our managed node + git in PATH.

        Also redirects npm's global config to our managed dir so npm never
        tries to read/write the system npmrc (avoids Access Denied on
        system Node.js installs under C:\\Program Files).
        """
        env = os.environ.copy()
        path_prefix = ""
        # Always put managed node dir first so our node.exe wins over system node
        if self.node_dir.exists():
            path_prefix += str(self.node_dir) + os.pathsep
        if self._node_bin and str(self._node_bin) != str(self.node_dir):
            path_prefix += str(self._node_bin) + os.pathsep
        if self._git_bin:
            path_prefix += self._git_bin + os.pathsep
        if self._desktop_runtime_root is not None:
            path_prefix = str(DEFAULT_DESKTOP_DIR / "resources") + os.pathsep + path_prefix
        if path_prefix:
            env["PATH"] = path_prefix + env.get("PATH", "")

        # Redirect npm global config to our managed dir
        try:
            global_npmrc_dir = self.node_dir / "etc"
            global_npmrc_dir.mkdir(parents=True, exist_ok=True)
            env["npm_config_globalconfig"] = str(global_npmrc_dir / "npmrc")
        except Exception:
            # Fall back: use temp dir if node_dir/etc is not writable
            try:
                import tempfile

                fallback = Path(tempfile.gettempdir()) / "openclaw_npmrc"
                fallback.mkdir(parents=True, exist_ok=True)
                env["npm_config_globalconfig"] = str(fallback / "npmrc")
            except Exception:
                pass

        return env

    def _get_npm_path(self) -> str | None:
        """Find npm executable (prefer .cmd to avoid PS1 execution policy issues)."""
        # 1. Check managed node dir directly
        for search_dir in filter(None, [self._node_bin, self.node_dir]):
            for name in ("npm.cmd", "npm.exe", "npm"):
                p = search_dir / name
                if p.exists():
                    return str(p)

        # 2. Search using our modified PATH (includes managed node dir)
        env = self._get_env()
        modified_path = env.get("PATH", "")
        for ext in (".cmd", ".exe", ""):
            found = shutil.which(f"npm{ext}", path=modified_path)
            if found:
                return found

        # 3. Fallback: npm.cmd is missing but the module exists — regenerate shim
        #    Node ships npm as a bundled module; sometimes only node.exe survives
        #    a partial extraction or upgrade, leaving npm.cmd absent.
        for search_dir in filter(None, [self._node_bin, self.node_dir]):
            npm_cli = search_dir / "node_modules" / "npm" / "bin" / "npm-cli.js"
            node_exe = search_dir / "node.exe"
            if npm_cli.exists() and node_exe.exists():
                shim = search_dir / "npm.cmd"
                try:
                    shim.write_text(
                        "@ECHO off\r\n"
                        "SETLOCAL\r\n"
                        'SET "NODE_EXE=%~dp0\\node.exe"\r\n'
                        'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n'
                        '"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n',
                        encoding="utf-8",
                    )
                    self.log.info(f"Regenerated missing npm.cmd shim at {shim}")
                    return str(shim)
                except Exception as e:
                    self.log.warn(f"Failed to regenerate npm.cmd: {e}")

        # 4. System PATH (unmodified)
        return shutil.which("npm")

    def _get_node_version(self, node_path: str) -> str | None:
        try:
            r = self._run(
                [node_path, "--version"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=10,
            )
            ver = r.stdout.strip()
            return ver if ver.startswith("v") else None
        except Exception:
            return None

    def add_to_path(self) -> bool:
        """Add managed node dir + npm global bin to the user's persistent PATH."""
        self.log.step("Adding Node.js & npm to system PATH…")
        import winreg

        dirs_to_add = []
        # Our managed node install
        if self.node_dir.exists():
            dirs_to_add.append(str(self.node_dir))
        # npm global bin (where openclaw.cmd lives)
        npm_global = Path.home() / "AppData" / "Roaming" / "npm"
        if npm_global.exists():
            dirs_to_add.append(str(npm_global))

        if not dirs_to_add:
            if self._node_bin and shutil.which("node"):
                self.log.info("Node.js already in PATH; no directories to add")
                return True
            self.log.warn("No directories to add to PATH")
            return False

        try:
            key = winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Environment",
                0,
                winreg.KEY_READ | winreg.KEY_WRITE,
            )
            current_path, _ = winreg.QueryValueEx(key, "Path")
            current_lower = current_path.lower()

            added = []
            for d in dirs_to_add:
                if d.lower() not in current_lower:
                    added.append(d)

            if not added:
                self.log.info("PATH already contains required directories")
                winreg.CloseKey(key)
                return True

            new_path = ";".join(added) + ";" + current_path.rstrip(";")
            winreg.SetValueEx(key, "Path", 0, winreg.REG_EXPAND_SZ, new_path)
            winreg.CloseKey(key)

            # Broadcast WM_SETTINGCHANGE so Explorer picks it up
            try:
                import ctypes

                HWND_BROADCAST = 0xFFFF
                WM_SETTINGCHANGE = 0x001A
                ctypes.windll.user32.SendMessageTimeoutW(
                    HWND_BROADCAST, WM_SETTINGCHANGE, 0, "Environment", 0x0002, 5000, None
                )
            except Exception:
                pass

            for d in added:
                self.log.info(f"  Added to PATH: {d}")

            # Also ensure our node_dir comes BEFORE system nodejs in
            # the machine-level PATH (system PATH is evaluated first).
            self._prepend_before_system_nodejs(str(self.node_dir))

            self.log.success("PATH updated (restart terminal to take effect)")

            # Register rollback. Default-arg pattern intentionally captures the
            # *current* value of `added` so the closure has its own snapshot.
            def _rollback_path(dirs=list(added)):  # noqa: B006, B008
                try:
                    import winreg

                    key = winreg.OpenKey(
                        winreg.HKEY_CURRENT_USER,
                        r"Environment",
                        0,
                        winreg.KEY_READ | winreg.KEY_WRITE,
                    )
                    current, _ = winreg.QueryValueEx(key, "Path")
                    parts = [
                        p
                        for p in current.split(";")
                        if p.strip().lower() not in {d.lower() for d in dirs}
                    ]
                    winreg.SetValueEx(key, "Path", 0, winreg.REG_EXPAND_SZ, ";".join(parts))
                    winreg.CloseKey(key)
                except Exception:
                    pass

            self._register_rollback("移除 PATH 条目", _rollback_path)

            return True

        except Exception as e:
            self.log.error(f"Failed to update PATH: {e}")
            return False
