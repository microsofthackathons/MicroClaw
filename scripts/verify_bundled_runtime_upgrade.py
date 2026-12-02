"""Verify real bundled desktop/core replacement in a disposable Windows fixture.

Runs the installer data/desktop transaction, not registry, Defender or shortcuts.
Use --phase seed, rollback, upgrade and repair in that order. Never use user state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import uuid
import zipfile
from pathlib import Path
from types import SimpleNamespace

REPO = Path(__file__).resolve().parents[1]


def run(command, log, *, timeout=600):
    with log.open("w", encoding="utf-8") as output:
        result = subprocess.run(
            command, stdout=output, stderr=output, timeout=timeout, creationflags=0x08000000
        )
    if result.returncode:
        raise RuntimeError(f"Command failed ({result.returncode}); see {log}")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def isolate(root):
    for key in list(os.environ):
        upper = key.upper()
        if (
            upper.startswith(("OPENCLAW_", "MICROCLAW_", "VITEST"))
            or any(part in upper for part in ("TOKEN", "SECRET", "PASSWORD", "API_KEY"))
            or upper in {"NODE_ENV", "NODE_OPTIONS", "NODE_COMPILE_CACHE"}
        ):
            del os.environ[key]
    info = json.loads((root / "fixture-info.json").read_text(encoding="utf-8"))
    environment = info["environment"]
    for location in [
        info["runtime"],
        info["node"],
        *(
            environment[key]
            for key in (
                "HOME",
                "USERPROFILE",
                "APPDATA",
                "LOCALAPPDATA",
                "TEMP",
                "TMP",
                "OPENCLAW_HOME",
                "OPENCLAW_STATE_DIR",
                "OPENCLAW_CONFIG_PATH",
                "OPENCLAW_NODE_DIR",
                "MICROCLAW_DIR",
                "MICROCLAW_PERF_FIXTURE",
            )
        ),
    ]:
        if not Path(location).resolve().is_relative_to(root):
            raise ValueError("Fixture configuration escaped the isolated root")
    os.environ.update(environment)
    return environment


def safe_unzip(archive, destination):
    with zipfile.ZipFile(archive) as source:
        for item in source.infolist():
            target = (destination / item.filename).resolve()
            if not target.is_relative_to(destination.resolve()):
                raise ValueError("Desktop archive escaped fixture")
        source.extractall(destination)


def seed(args, root):
    if root.exists():
        raise ValueError("Seed requires a new fixture directory; existing evidence is preserved")
    root.mkdir(parents=True)
    (root / ".microclaw-upgrade-fixture").write_text("disposable", encoding="utf-8")
    home = root / "home"
    appdata = root / "appData"
    desktop = home / ".microclaw"
    state = home / ".openclaw"
    user_data = appdata / "microclaw"
    for directory in (
        home,
        appdata,
        desktop,
        state,
        user_data,
        root / "sessionData",
        root / "temp",
        root / "localAppData",
    ):
        directory.mkdir(parents=True, exist_ok=True)
    node = shutil.which("node")
    # Junctions expose the fixture paths expected by the existing headless Electron entry.
    subprocess.run(
        [
            node,
            "-e",
            'const fs=require("node:fs");fs.symlinkSync(process.argv[1],process.argv[2],"junction");',
            str(state),
            str(root / "state"),
        ],
        check=True,
        creationflags=0x08000000,
    )
    subprocess.run(
        [
            node,
            "-e",
            'const fs=require("node:fs");fs.symlinkSync(process.argv[1],process.argv[2],"junction");',
            str(user_data),
            str(root / "userData"),
        ],
        check=True,
        creationflags=0x08000000,
    )
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    token = str(uuid.uuid4())
    marker_token = str(uuid.uuid4())
    marker = root / "fixture.json"
    marker.write_text(
        json.dumps(
            {
                "kind": "microclaw.performance.fixture.v1",
                "disposable": True,
                "token": marker_token,
                "gatewayPort": port,
            }
        ),
        encoding="utf-8",
    )
    env = {
        key: value
        for key, value in os.environ.items()
        if key.upper()
        in {
            "PATH",
            "SYSTEMROOT",
            "WINDIR",
            "COMSPEC",
            "PROGRAMFILES",
            "PROGRAMFILES(X86)",
            "NUMBER_OF_PROCESSORS",
            "PROCESSOR_ARCHITECTURE",
            "OS",
            "PATHEXT",
        }
    }
    env.update(
        HOME=str(home),
        USERPROFILE=str(home),
        APPDATA=str(appdata),
        LOCALAPPDATA=str(root / "localAppData"),
        TEMP=str(root / "temp"),
        TMP=str(root / "temp"),
        OPENCLAW_HOME=str(home),
        OPENCLAW_STATE_DIR=str(state),
        OPENCLAW_CONFIG_PATH=str(state / "openclaw.json"),
        OPENCLAW_NODE_DIR=str(root / "node"),
        MICROCLAW_DIR=str(desktop),
        NODE_DISABLE_COMPILE_CACHE="1",
        MICROCLAW_PERF_FIXTURE=str(marker),
        MICROCLAW_PERF_TOKEN=marker_token,
    )
    info = {
        "runtime": str(user_data / "runtime/openclaw"),
        "node": str(desktop / "resources/node.exe"),
        "port": port,
        "token": token,
        "sourceVersion": args.source_version,
        "environment": env,
    }
    (root / "fixture-info.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
    isolate(root)
    safe_unzip(args.baseline_zip.resolve(), desktop)
    run(
        [str(desktop / "MicroClawDesktop.exe"), "--prepare-installer-runtime"],
        root / "baseline-prepare.log",
    )
    metadata = json.loads(
        (Path(info["runtime"]) / "node_modules/openclaw/package.json").read_text(encoding="utf-8")
    )
    if metadata["version"] != args.source_version:
        raise ValueError("Baseline archive has the wrong core version")
    workspace = state / "workspace"
    workspace.mkdir(exist_ok=True)
    plugins_allow: list[str] = []
    plugins_entries: dict[str, dict] = {}
    plugins_load_paths: list[str] = []
    seeded_bundled_plugins: dict[str, str] = {}

    baseline_todos = desktop / "resources" / "microclaw-todos"
    if baseline_todos.is_dir():
        todo_hash = hashlib.sha256()
        for name in ("package.json", "openclaw.plugin.json", "index.mjs", "store.mjs"):
            todo_hash.update(name.encode("utf-8"))
            todo_hash.update((baseline_todos / name).read_bytes())
        installed_todos = state / "bundled-plugins" / f"microclaw-todos-{todo_hash.hexdigest()}"
        installed_todos.mkdir(parents=True, exist_ok=True)
        for name in ("package.json", "openclaw.plugin.json", "index.mjs", "store.mjs"):
            shutil.copy2(baseline_todos / name, installed_todos / name)
        plugins_allow.append("microclaw-todos")
        plugins_entries["microclaw-todos"] = {"enabled": True}
        plugins_load_paths.append(str(installed_todos))
        seeded_bundled_plugins["microclaw-todos"] = str(installed_todos)

    plugins_config: dict = {"allow": plugins_allow}
    if plugins_entries:
        plugins_config["entries"] = plugins_entries
    if plugins_load_paths:
        plugins_config["load"] = {"paths": plugins_load_paths}

    config = {
        "gateway": {
            "mode": "local",
            "bind": "loopback",
            "port": port,
            "auth": {"mode": "token", "token": token},
        },
        "agents": {
            "ownership": "explicit",
            "entries": {"main": {}},
            "defaults": {"workspace": str(workspace)},
        },
        "plugins": plugins_config,
        "skills": {"allowBundled": []},
        "tools": {"deny": ["*"]},
        "cron": {"enabled": False},
    }
    (state / "openclaw.json").write_text(json.dumps(config), encoding="utf-8")
    info["seededBundledPlugins"] = seeded_bundled_plugins
    (root / "fixture-info.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
    samples = {
        "workspace/USER.md": "Preserve the synthetic workspace",
        "credentials/fixture.json": '{"synthetic":true}',
        "openclaw-weixin/fixture.json": '{"syntheticAccount":"upgrade-only"}',
        "media/fixture.txt": "preserve attachment",
        "microclaw-todos/todos.json": '{"version":1,"items":[],"receipts":[],"nextDeliveryAt":0}',
    }
    for relative, content in samples.items():
        target = state / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    (user_data / "settings.json").write_text(
        '{"autoStart":false,"minimizeToTray":false}', encoding="utf-8"
    )
    run(
        [
            node,
            str(REPO / "scripts/verify_bundled_history.cjs"),
            str(root),
            "seed",
            args.source_version,
        ],
        root / "seed-history.log",
    )
    (root / "protected-files.json").write_text(
        json.dumps({relative: digest(state / relative) for relative in samples}, indent=2),
        encoding="utf-8",
    )
    (root / "seed-complete").write_text(args.source_version, encoding="utf-8")


def verify_files(root):
    state = root / "home/.openclaw"
    expected = json.loads((root / "protected-files.json").read_text(encoding="utf-8"))
    for relative, sha in expected.items():
        if digest(state / relative) != sha:
            raise RuntimeError(f"Protected fixture changed: {relative}")


def verify_bundled_plugins(root, expected_version):
    state = root / "home/.openclaw"
    info = json.loads((root / "fixture-info.json").read_text(encoding="utf-8"))
    seeded = info.get("seededBundledPlugins") or {}
    if not seeded:
        return
    config = json.loads((state / "openclaw.json").read_text(encoding="utf-8"))
    load_paths = config.get("plugins", {}).get("load", {}).get("paths") or []
    if "microclaw-todos" in seeded:
        todo_paths = [
            Path(item)
            for item in load_paths
            if Path(item).parent.resolve() == (state / "bundled-plugins").resolve()
            and Path(item).name.startswith("microclaw-todos-")
        ]
        if len(todo_paths) != 1:
            raise RuntimeError(f"Expected 1 microclaw-todos load path, found {todo_paths!r}")
        peer = json.loads((todo_paths[0] / "package.json").read_text(encoding="utf-8"))[
            "peerDependencies"
        ]["openclaw"]
        if peer != expected_version:
            raise RuntimeError(
                f"microclaw-todos peerDependencies.openclaw={peer!r}, expected {expected_version!r}"
            )


def upgrade(args, root):
    if not (root / "seed-complete").is_file():
        raise ValueError("Seed the isolated old installation first")
    isolate(root)
    sys.path.insert(0, str(REPO))
    if args.frozen_payload:
        from verify_exe_upgrade_stage import FrozenDeployer

        payload = args.frozen_payload.resolve()
        internal = payload / "_internal"
        executable = payload / "MicroClawInstaller.exe"
        manifest = json.loads((internal / "install-manifest.json").read_text(encoding="utf-8-sig"))
        if digest(args.target_zip) != manifest["desktopArchiveSha256"]:
            raise ValueError("Frozen installer and target desktop archive disagree")
        sys.meta_path.insert(0, FrozenDeployer(executable, internal))
        sys.frozen = True
        sys._MEIPASS = str(internal)
        sys.executable = str(executable)
    from deployer.openclaw_version import OPENCLAW_TARGET_VERSION
    from deployer.windows_setup import DEFAULT_DESKTOP_DIR, WindowsSetup

    info = json.loads((root / "fixture-info.json").read_text(encoding="utf-8"))
    runtime = Path(info["runtime"])
    before = json.loads(
        (runtime / "node_modules/openclaw/package.json").read_text(encoding="utf-8")
    )["version"]
    if DEFAULT_DESKTOP_DIR.resolve() != (root / "home/.microclaw").resolve():
        raise ValueError("Installer escaped the disposable desktop")

    class Log:
        def __getattr__(self, name):
            return lambda message: print(f"[{name}] {message}", flush=True)

    values = {"gateway.port": info["port"], "model.base_url": "", "model.api_key": ""}
    setup = WindowsSetup(
        SimpleNamespace(get=lambda key, default=None: values.get(key, default)), Log()
    )
    setup.use_bundled_runtime = True
    setup._package_upgrade_is_idle = lambda: setup.get_active_gateway() is None
    setup._add_to_user_path = lambda *_: None
    setup._find_local_desktop_zip = lambda: args.target_zip.resolve()
    setup._bundled_install_manifest = json.loads(
        args.target_manifest.read_text(encoding="utf-8-sig")
    )
    setup._desktop_install_is_current = lambda: False
    setup._install_officecli = lambda *_: None
    setup._install_openclaw_with_registry_fallback = lambda *_: (_ for _ in ()).throw(
        AssertionError("Core npm install is forbidden")
    )
    if args.phase == "repair" and before != OPENCLAW_TARGET_VERSION:
        raise ValueError("Repair requires the target core already installed")
    original_migrate = setup._validate_bundled_migration

    def migration(transaction, installed, environment):
        original_migrate(transaction, installed, environment)
        if args.phase == "rollback":
            raise RuntimeError("Injected failure after real Doctor and history admission")

    setup._validate_bundled_migration = migration
    start = time.monotonic()
    try:
        for method in (
            "prepare_openclaw_update",
            "prepare_openclaw_upgrade",
            "install_desktop_client",
            "write_config",
        ):
            if not getattr(setup, method)():
                raise RuntimeError(f"Installer step failed: {method}")
        transaction = setup._bundled_upgrade
        valid = setup.begin_openclaw_upgrade_validation()
        if args.phase == "rollback":
            if valid or not setup.rollback_openclaw_upgrade():
                raise RuntimeError(
                    "Injected migration failure did not restore the old installation"
                )
            expected = before
        else:
            if not valid:
                raise RuntimeError("Target migration/readiness failed")
            expected = OPENCLAW_TARGET_VERSION
            run(
                [
                    info["node"],
                    str(REPO / "scripts/verify_bundled_history.cjs"),
                    str(root),
                    "write",
                    expected,
                ],
                root / f"{args.phase}-history.log",
            )
            if not setup.commit_openclaw_upgrade():
                raise RuntimeError("Installer transaction did not commit")
        verify_files(root)
        verify_bundled_plugins(root, expected)
        run(
            [
                info["node"],
                str(REPO / "scripts/verify_bundled_history.cjs"),
                str(root),
                "verify",
                expected,
            ],
            root / f"{args.phase}-restart.log",
        )
        report = {
            "phase": args.phase,
            "sourceVersion": before,
            "targetVersion": OPENCLAW_TARGET_VERSION,
            "observedVersion": expected,
            "historyPreserved": True,
            "filesPreserved": True,
            "coreNpmInstall": False,
            "backup": str(transaction.archive),
            "seconds": round(time.monotonic() - start, 2),
            "frozenInstaller": bool(args.frozen_payload),
            "systemInstallationTested": False,
        }
        (root / f"{args.phase}-result.json").write_text(
            json.dumps(report, indent=2), encoding="utf-8"
        )
        print(json.dumps(report), flush=True)
    except BaseException:
        if setup._bundled_upgrade:
            setup.rollback_openclaw_upgrade()
        raise
    finally:
        if setup._bundled_upgrade:
            setup._bundled_upgrade.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--phase", choices=["seed", "rollback", "upgrade", "repair"], required=True)
    parser.add_argument("--fixture-root", type=Path, required=True)
    parser.add_argument("--baseline-zip", type=Path)
    parser.add_argument("--source-version", default="2026.10.10")
    parser.add_argument("--target-zip", type=Path)
    parser.add_argument("--target-manifest", type=Path)
    parser.add_argument(
        "--frozen-payload",
        type=Path,
        help="Built/extracted MicroClawInstaller directory; executes the real frozen deployer modules",
    )
    args = parser.parse_args()
    root = args.fixture_root.resolve()
    if (
        os.name != "nt"
        or not root.is_relative_to((REPO / "build").resolve())
        or root == (REPO / "build").resolve()
    ):
        parser.error("Use a disposable child directory of this repository's build/ on Windows")
    if args.phase == "seed":
        if not args.baseline_zip:
            parser.error("seed requires --baseline-zip")
        seed(args, root)
    else:
        if not args.target_zip or not args.target_manifest:
            parser.error("validation requires --target-zip and --target-manifest")
        upgrade(args, root)


if __name__ == "__main__":
    main()
