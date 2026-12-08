import hashlib
import json
import os
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from deployer.lightweight_backup import BACKUP_SCOPE, create_lightweight_archive
from deployer.openclaw_version import OPENCLAW_TARGET_VERSION
from deployer.windows_setup import WindowsSetup


def _todo_plugin_bundle(host_version: str, extra_js: str = "") -> dict[str, str]:
    return {
        "package.json": json.dumps(
            {
                "name": "@microclaw/todos",
                "version": "0.1.0",
                "peerDependencies": {"openclaw": host_version},
                "openclaw": {"extensions": ["./index.mjs"]},
            }
        ),
        "openclaw.plugin.json": json.dumps({"id": "microclaw-todos"}),
        "index.mjs": f"// todos {host_version}\n{extra_js}",
        "store.mjs": "// store\n",
    }


def _qwen_plugin_bundle(host_version: str, extra_js: str = "") -> dict[str, str]:
    files = {
        "package.json": json.dumps(
            {
                "name": "@openclaw/qwen-provider",
                "version": "2026.11.12",
                "openclaw": {
                    "extensions": ["./index.ts"],
                    "runtimeExtensions": ["./dist/index.js"],
                },
            }
        ),
        "openclaw.plugin.json": json.dumps({"id": "qwen"}),
        "dist/index.js": f"// qwen {host_version}\n{extra_js}",
    }
    manifest_files = [
        {
            "path": relative,
            "size": len(content.encode("utf-8")),
            "sha256": hashlib.sha256(content.encode("utf-8")).hexdigest(),
        }
        for relative, content in sorted(files.items())
    ]
    tree_sha256 = hashlib.sha256(
        "\n".join(f"{f['path']}|{f['size']}|{f['sha256']}" for f in manifest_files).encode("utf-8")
    ).hexdigest()
    return {
        **files,
        "microclaw-runtime.json": json.dumps(
            {
                "contract": "microclaw.qwen-runtime.v1",
                "packageName": "@openclaw/qwen-provider",
                "packageVersion": "2026.11.12",
                "pluginId": "qwen",
                "hostVersion": host_version,
                "treeSha256": tree_sha256,
                "files": manifest_files,
            }
        ),
    }


def _stage_todo_plugin(source: Path, state_dir: Path) -> tuple[Path, str]:
    fingerprint = WindowsSetup._verify_todo_plugin_source(source)
    destination = state_dir / "bundled-plugins" / f"microclaw-todos-{fingerprint}"
    if destination.exists():
        shutil.rmtree(destination)
    destination.mkdir(parents=True, exist_ok=True)
    for name in ("package.json", "openclaw.plugin.json", "index.mjs", "store.mjs"):
        shutil.copy2(source / name, destination / name)
    return destination, fingerprint


def _stage_qwen_plugin(source: Path, state_dir: Path) -> tuple[Path, str]:
    fingerprint = WindowsSetup._verify_qwen_plugin_source(source)
    destination = state_dir / "bundled-plugins" / f"openclaw-qwen-{fingerprint}"
    if destination.exists():
        shutil.rmtree(destination)
    shutil.copytree(source, destination)
    return destination, fingerprint


class BundledInstallerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.home = self.root / "home"
        self.desktop = self.home / ".microclaw"
        self.appdata = self.root / "roaming"
        self.state = self.home / ".openclaw"
        self.runtime = self.appdata / "microclaw/runtime/openclaw"
        for context in (
            patch.dict(
                os.environ,
                {"APPDATA": str(self.appdata), "OPENCLAW_NODE_DIR": str(self.root / "node")},
            ),
            patch("deployer.windows_setup.DEFAULT_DESKTOP_DIR", self.desktop),
            patch("deployer.windows_setup.Path.home", return_value=self.home),
        ):
            context.start()
            self.addCleanup(context.stop)
        config = Mock()
        config.get.side_effect = lambda _key, default=None: default
        self.setup = WindowsSetup(config, Mock())
        self.setup.use_bundled_runtime = True
        self.setup._package_upgrade_is_idle = Mock(return_value=True)
        self.setup._gateway_is_stopped_for_upgrade = Mock(return_value=True)
        self.setup._process_snapshot = Mock(return_value={})
        self.setup._openclaw_search_roots = Mock(return_value=[])
        self.setup._add_to_user_path = Mock()
        self.setup._bundled_install_manifest = None
        self.setup._get_env = Mock(return_value={})
        self.setup._run = Mock(side_effect=self.run_helper)
        self.setup._install_openclaw_with_registry_fallback = Mock(
            side_effect=AssertionError("Core npm install is forbidden")
        )
        self.archive = self.root / "desktop.zip"
        with zipfile.ZipFile(self.archive, "w") as archive:
            for name in (
                "MicroClawDesktop.exe",
                "resources/app.asar",
                "resources/node.exe",
                "resources/openclaw.asar",
            ):
                archive.writestr(name, "new-" + name)
            archive.writestr(
                "resources/openclaw-weixin/package.json",
                json.dumps(
                    {
                        "name": "@tencent-weixin/openclaw-weixin",
                        "version": "2.4.10",
                        "microclaw": {"nativeAccountStorageVersion": 1},
                    }
                ),
            )
            archive.writestr(
                "resources/openclaw-weixin/microclaw-runtime.json",
                json.dumps(
                    {
                        "treeSha256": "a" * 64,
                    }
                ),
            )
            for relative, content in _todo_plugin_bundle(OPENCLAW_TARGET_VERSION).items():
                archive.writestr(f"resources/microclaw-todos/{relative}", content)
            for relative, content in _qwen_plugin_bundle(OPENCLAW_TARGET_VERSION).items():
                archive.writestr(f"resources/openclaw-qwen/{relative}", content)
        self.setup._find_local_desktop_zip = Mock(return_value=self.archive)
        self.setup._desktop_install_is_current = Mock(return_value=False)
        self.addCleanup(self.close_transaction)

    def close_transaction(self):
        if self.setup._bundled_upgrade:
            self.setup._bundled_upgrade.close()

    def run_helper(self, command, **kwargs):
        if "--prepare-installer-runtime" in command:
            env = kwargs.get("env") or {}
            # Mirror desktop getOpenClawStateDir(): fall back to %APPDATA%\openclaw
            # on fresh installs when OPENCLAW_STATE_DIR is not passed.
            if env.get("OPENCLAW_STATE_DIR"):
                state_dir = Path(env["OPENCLAW_STATE_DIR"])
            elif (self.state / "openclaw.json").exists():
                state_dir = self.state
            else:
                state_dir = self.appdata / "openclaw"
            shutil.copytree(
                self.desktop / "resources/openclaw-weixin",
                state_dir / "extensions/openclaw-weixin",
                dirs_exist_ok=True,
            )
            package = self.runtime / "node_modules/openclaw"
            package.mkdir(parents=True, exist_ok=True)
            (package / "package.json").write_text(
                json.dumps({"name": "openclaw", "version": OPENCLAW_TARGET_VERSION})
            )
            (package / "openclaw.mjs").write_text("entry")
            (self.runtime / ".microclaw-version").write_text("fixture-cache")
            lines = [
                "MICROCLAW_INSTALLER_RUNTIME " + json.dumps({"runtimeRoot": str(self.runtime)}),
                "MICROCLAW_INSTALLER_WEIXIN "
                + json.dumps(
                    {
                        "nativeAccountStorageVersion": 1,
                        "packageVersion": "2.4.10",
                        "treeSha256": "a" * 64,
                    }
                ),
            ]
            if "--prepare-installer-bundled-plugins" in command:
                todo_root, todo_fp = _stage_todo_plugin(
                    self.desktop / "resources/microclaw-todos", state_dir
                )
                qwen_root, qwen_fp = _stage_qwen_plugin(
                    self.desktop / "resources/openclaw-qwen", state_dir
                )
                lines.append(
                    "MICROCLAW_INSTALLER_BUNDLED_PLUGINS "
                    + json.dumps(
                        {
                            "microclawTodos": {
                                "id": "microclaw-todos",
                                "runtimeRoot": str(todo_root),
                                "fingerprint": todo_fp,
                                "hostVersion": OPENCLAW_TARGET_VERSION,
                            },
                            "openclawQwen": {
                                "id": "qwen",
                                "runtimeRoot": str(qwen_root),
                                "fingerprint": qwen_fp,
                                "hostVersion": OPENCLAW_TARGET_VERSION,
                            },
                        }
                    )
                )
            return SimpleNamespace(
                returncode=0,
                stdout="\n".join(lines),
                stderr="",
            )
        if command[-2:] == ["config", "validate"]:
            return SimpleNamespace(returncode=0, stdout="valid", stderr="")
        raise AssertionError(f"Unexpected command: {command}")

    def test_new_install_uses_bundled_runtime_without_npm_core_or_gateway_launch(self):
        self.assertTrue(self.setup.prepare_openclaw_update())
        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        with patch.dict(os.environ, {"OPENCLAW_STATE_DIR": str(self.root / "ambient-state")}):
            self.assertTrue(self.setup.install_desktop_client())
        helper_call = next(
            call
            for call in self.setup._run.call_args_list
            if "--prepare-installer-runtime" in call.args[0]
        )
        self.assertEqual(helper_call.kwargs["env"]["OPENCLAW_STATE_DIR"], str(self.state))
        self.assertTrue(
            (self.state / "extensions/openclaw-weixin/microclaw-runtime.json").is_file()
        )
        self.assertFalse((self.appdata / "openclaw").exists())
        self.state.mkdir(parents=True, exist_ok=True)
        (self.state / "openclaw.json").write_text('{"gateway":{"mode":"local"}}')
        with patch.object(self.setup, "_validate_bundled_migration") as migrate:
            self.assertTrue(self.setup.begin_openclaw_upgrade_validation())
            self.assertTrue(self.setup.commit_openclaw_upgrade())
        migrate.assert_not_called()
        self.setup._install_openclaw_with_registry_fallback.assert_not_called()
        command = self.setup._find_openclaw_cmd()
        self.assertEqual(
            command,
            [
                str(self.desktop / "resources/node.exe"),
                str(self.runtime / "node_modules/openclaw/openclaw.mjs"),
            ],
        )
        self.assertTrue((self.desktop / "microclaw-openclaw.cmd").is_file())
        self.assertEqual(
            json.loads((self.desktop / "upgrade/bundled-upgrade.json").read_text())["phase"],
            "committed",
        )

    def test_incomplete_desktop_package_fails_before_success_and_recovers(self):
        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        with zipfile.ZipFile(self.archive, "w") as archive:
            archive.writestr("MicroClawDesktop.exe", "incomplete")
        self.assertFalse(self.setup.install_desktop_client())
        self.assertTrue(self.setup.rollback_openclaw_upgrade())
        self.assertFalse((self.desktop / "MicroClawDesktop.exe").exists())
        self.setup._install_openclaw_with_registry_fallback.assert_not_called()

    def test_unknown_existing_data_is_not_overwritten_without_a_snapshot_source(self):
        self.state.mkdir(parents=True)
        config = self.state / "openclaw.json"
        config.write_text('{"keep":true}')
        self.assertFalse(self.setup.prepare_openclaw_upgrade())
        self.assertEqual(config.read_text(), '{"keep":true}')
        self.assertTrue(self.setup.rollback_openclaw_upgrade())
        self.setup._run.assert_not_called()

    def test_cross_version_validation_requires_migration_before_commit(self):
        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        self.assertTrue(self.setup.install_desktop_client())
        tx = self.setup._bundled_upgrade
        tx.data["sourceVersion"] = "2026.10.5"
        with patch.object(
            self.setup,
            "_validate_bundled_migration",
            side_effect=RuntimeError("history unavailable"),
        ) as migrate:
            self.assertFalse(self.setup.begin_openclaw_upgrade_validation())
        migrate.assert_called_once()
        self.assertNotEqual(tx.data["phase"], "committed")

    def test_malformed_user_config_is_preserved_instead_of_reset(self):
        self.state.mkdir(parents=True)
        config = self.state / "openclaw.json"
        config.write_text("malformed-user-config")
        self.assertFalse(self.setup.write_config())
        self.assertEqual(config.read_text(), "malformed-user-config")

    def test_cross_version_doctor_precedes_strict_target_config_validation(self):
        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        self.assertTrue(self.setup.install_desktop_client())
        tx = self.setup._bundled_upgrade
        tx.data["sourceVersion"] = "2026.10.10"
        order = []

        def validate(command, **_kwargs):
            self.assertEqual(command[-2:], ["config", "validate"])
            self.assertEqual(order, ["migrated"])
            order.append("validated")
            return SimpleNamespace(returncode=0, stdout="valid", stderr="")

        with (
            patch.object(
                self.setup,
                "_validate_bundled_migration",
                side_effect=lambda *_: order.append("migrated"),
            ),
            patch.object(self.setup, "_run", side_effect=validate),
        ):
            self.assertTrue(self.setup.begin_openclaw_upgrade_validation())
        self.assertEqual(order, ["migrated", "validated"])

    def test_manifest_digest_mismatch_cannot_publish_the_desktop(self):
        self.setup._bundled_install_manifest = {"desktopArchiveSha256": "0" * 64}
        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        self.assertFalse(self.setup.install_desktop_client())
        self.assertFalse((self.desktop / "MicroClawDesktop.exe").exists())
        self.assertTrue(self.setup.rollback_openclaw_upgrade())

    def _seed_existing_10_10_install(self, config_payload: dict) -> Path:
        old_todo_src = self.root / "old-todo"
        for relative, content in _todo_plugin_bundle("2026.10.10").items():
            target = old_todo_src / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        old_todo_hash = hashlib.sha256()
        for name in ("package.json", "openclaw.plugin.json", "index.mjs", "store.mjs"):
            old_todo_hash.update(name.encode("utf-8"))
            old_todo_hash.update((old_todo_src / name).read_bytes())
        old_todo = self.state / "bundled-plugins" / f"microclaw-todos-{old_todo_hash.hexdigest()}"
        shutil.copytree(old_todo_src, old_todo)

        self.state.mkdir(parents=True, exist_ok=True)
        config_path = self.state / "openclaw.json"
        config_path.write_text(json.dumps(config_payload, indent=2), encoding="utf-8")

        package = self.runtime / "node_modules/openclaw"
        package.mkdir(parents=True, exist_ok=True)
        (package / "package.json").write_text(
            json.dumps({"name": "openclaw", "version": "2026.10.10"}), encoding="utf-8"
        )
        (package / "openclaw.mjs").write_text("old-entry", encoding="utf-8")
        self.setup._detect_openclaw_installation = Mock(
            return_value=SimpleNamespace(
                version="2026.10.10",
                prefix=self.runtime,
                package_dir=package,
                entry_path=package / "openclaw.mjs",
                shim_paths=(),
            )
        )

        def fake_lightweight_backup(transaction, _source, _node, _env):
            plan = transaction.backup_dir / "plan.json"
            plan.write_text(
                json.dumps(
                    {
                        "scope": BACKUP_SCOPE,
                        "verifiedSqlite": True,
                        "sourceVersion": "2026.10.10",
                        "stateDir": str(self.state),
                        "desktopDir": str(transaction.user_data),
                        "workspaceDirs": [],
                        "directories": [],
                        "protectedRoots": [str(config_path)],
                        "entries": [
                            {
                                "sourcePath": str(config_path),
                                "stagedPath": str(config_path),
                                "kind": "config",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            create_lightweight_archive(
                plan,
                transaction.archive,
                state_dir=self.state,
                desktop_dir=transaction.user_data,
                source_version="2026.10.10",
                progress=Mock(),
            )
            transaction.save(
                "backed-up",
                archiveSha256=transaction.archive_digest(),
                backupScope=BACKUP_SCOPE,
            )

        self.setup._create_lightweight_upgrade_backup = Mock(side_effect=fake_lightweight_backup)
        self.setup._run_weixin_native_migration = Mock(
            return_value={
                "contract": "microclaw.weixin-native-migration.v1",
                "requiresDoctor": False,
                "verified": True,
            }
        )
        return old_todo

    def test_cross_version_upgrade_stages_todo_plugin_updates_load_paths_and_commits(self):
        custom_plugin = str(self.root / "custom-plugin")
        old_todo = self._seed_existing_10_10_install({"gateway": {"mode": "local"}})
        config_path = self.state / "openclaw.json"
        config_path.write_text(
            json.dumps(
                {
                    "gateway": {"mode": "local"},
                    "plugins": {
                        "entries": {
                            "microclaw-todos": {"enabled": True},
                        },
                        "load": {"paths": [str(old_todo), custom_plugin]},
                    },
                },
                indent=2,
            ),
            encoding="utf-8",
        )

        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        self.assertTrue(self.setup.install_desktop_client())

        helper_cmd = self.setup._run.call_args_list[0].args[0]
        self.assertIn("--prepare-installer-bundled-plugins", helper_cmd)

        observed_before_doctor = {}

        def check_before_doctor(_tx, _installed, _env):
            current_cfg = json.loads(config_path.read_text(encoding="utf-8"))
            observed_before_doctor["paths"] = list(current_cfg["plugins"]["load"]["paths"])
            todo_path = Path(current_cfg["plugins"]["load"]["paths"][0])
            observed_before_doctor["todo_peer"] = json.loads(
                (todo_path / "package.json").read_text(encoding="utf-8")
            )["peerDependencies"]["openclaw"]

        with patch.object(
            self.setup, "_validate_bundled_migration", side_effect=check_before_doctor
        ):
            self.assertTrue(self.setup.begin_openclaw_upgrade_validation())

        expected_todo_fp = WindowsSetup._verify_todo_plugin_source(
            self.desktop / "resources/microclaw-todos"
        )
        expected_todo = self.state / "bundled-plugins" / f"microclaw-todos-{expected_todo_fp}"
        self.assertEqual(
            observed_before_doctor["paths"],
            [str(expected_todo), custom_plugin],
        )
        self.assertEqual(observed_before_doctor["todo_peer"], OPENCLAW_TARGET_VERSION)
        self.assertTrue(self.setup.commit_openclaw_upgrade())

    def test_failed_migration_rolls_back_todo_plugin_and_load_paths(self):
        old_todo = self._seed_existing_10_10_install({"gateway": {"mode": "local"}})
        config_path = self.state / "openclaw.json"
        config_path.write_text(
            json.dumps(
                {
                    "gateway": {"mode": "local"},
                    "plugins": {
                        "entries": {
                            "microclaw-todos": {"enabled": True},
                        },
                        "load": {"paths": [str(old_todo)]},
                    },
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        self.assertTrue(self.setup.install_desktop_client())

        expected_todo_fp = WindowsSetup._verify_todo_plugin_source(
            self.desktop / "resources/microclaw-todos"
        )
        new_todo = self.state / "bundled-plugins" / f"microclaw-todos-{expected_todo_fp}"
        self.assertTrue(new_todo.is_dir())

        with patch.object(
            self.setup, "_validate_bundled_migration", side_effect=RuntimeError("doctor failed")
        ):
            self.assertFalse(self.setup.begin_openclaw_upgrade_validation())
        self.assertTrue(self.setup.rollback_openclaw_upgrade())

        self.assertTrue(old_todo.is_dir())
        self.assertFalse(new_todo.exists())
        restored_cfg = json.loads(config_path.read_text(encoding="utf-8"))
        self.assertEqual(restored_cfg["plugins"]["load"]["paths"], [str(old_todo)])

    def test_disabled_todo_plugin_preserves_policy_while_updating_stale_load_paths(self):
        old_todo = self._seed_existing_10_10_install({"gateway": {"mode": "local"}})
        config_path = self.state / "openclaw.json"
        config_path.write_text(
            json.dumps(
                {
                    "gateway": {"mode": "local"},
                    "plugins": {
                        "entries": {
                            "microclaw-todos": {"enabled": False},
                        },
                        "load": {"paths": [str(old_todo)]},
                    },
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        self.assertTrue(self.setup.install_desktop_client())

        expected_todo_fp = WindowsSetup._verify_todo_plugin_source(
            self.desktop / "resources/microclaw-todos"
        )
        new_todo = self.state / "bundled-plugins" / f"microclaw-todos-{expected_todo_fp}"
        updated_cfg = json.loads(config_path.read_text(encoding="utf-8"))
        self.assertEqual(updated_cfg["plugins"]["load"]["paths"], [str(new_todo)])
        self.assertEqual(updated_cfg["plugins"]["entries"]["microclaw-todos"], {"enabled": False})

    def test_post_doctor_bundled_todo_mutation_fails_validation(self):
        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        self.assertTrue(self.setup.install_desktop_client())
        tx = self.setup._bundled_upgrade
        tx.data["sourceVersion"] = "2026.10.10"
        expected_todo_fp = WindowsSetup._verify_todo_plugin_source(
            self.desktop / "resources/microclaw-todos"
        )
        todo_dir = self.state / "bundled-plugins" / f"microclaw-todos-{expected_todo_fp}"

        def tamper(_tx, _installed, _env):
            (todo_dir / "index.mjs").write_text("// tampered\n", encoding="utf-8")

        with patch.object(self.setup, "_validate_bundled_migration", side_effect=tamper):
            self.assertFalse(self.setup.begin_openclaw_upgrade_validation())
        self.assertNotEqual(tx.data["phase"], "committed")

    def test_missing_bundled_plugins_receipt_fails_desktop_preparation(self):
        self.assertTrue(self.setup.prepare_openclaw_upgrade())
        original_helper = self.run_helper

        def helper_without_bundled_receipt(command, **kwargs):
            result = original_helper(command, **kwargs)
            lines = [
                line
                for line in result.stdout.splitlines()
                if not line.startswith("MICROCLAW_INSTALLER_BUNDLED_PLUGINS ")
            ]
            return SimpleNamespace(
                returncode=result.returncode, stdout="\n".join(lines), stderr=result.stderr
            )

        self.setup._run.side_effect = helper_without_bundled_receipt
        self.assertFalse(self.setup.install_desktop_client())
        self.assertTrue(self.setup.rollback_openclaw_upgrade())

    def test_migration_validation_config_isolates_unmanaged_plugins_while_preserving_managed(self):
        bundled_todo = self.state / "bundled-plugins" / f"microclaw-todos-{'a' * 64}"
        bundled_todo.mkdir(parents=True, exist_ok=True)
        custom_load_dir = self.root / "custom-loaded-plugin"
        custom_load_dir.mkdir(parents=True, exist_ok=True)
        (custom_load_dir / "openclaw.plugin.json").write_text(
            json.dumps({"id": "custom-loaded"}), encoding="utf-8"
        )

        # Managed extensions should remain untouched; unmanaged extensions should be denied.
        for dirname, manifest_id in (
            ("openclaw-weixin", "openclaw-weixin"),
            ("llama-cpp", "llama-cpp"),
            ("parallel", "parallel"),
            ("third-party-dir", "third-party-id"),
            ("broken-manifest-ext", None),
        ):
            ext_dir = self.state / "extensions" / dirname
            ext_dir.mkdir(parents=True, exist_ok=True)
            if manifest_id:
                (ext_dir / "openclaw.plugin.json").write_text(
                    json.dumps({"id": manifest_id}), encoding="utf-8"
                )
            else:
                (ext_dir / "openclaw.plugin.json").write_text("{corrupt", encoding="utf-8")

        raw = {
            "gateway": {"mode": "local"},
            "channels": {"openclaw-weixin": {"enabled": True}},
            "plugins": {
                "allow": ["parallel", "third-party-id", "custom-loaded", "microclaw-todos"],
                "deny": ["existing-deny"],
                "slots": {"memory": "third-party-id", "contextEngine": "legacy"},
                "load": {"paths": [str(bundled_todo), str(custom_load_dir)]},
                "entries": {
                    "parallel": {"enabled": True},
                    "microclaw-todos": {"enabled": True},
                    "third-party-id": {"enabled": True},
                    "custom-loaded": {"enabled": True},
                    "broken-manifest-ext": {"enabled": True},
                },
            },
        }
        snapshot = json.loads(json.dumps(raw))
        prepared = WindowsSetup._prepare_migration_validation_config(raw, self.state, 19123)

        self.assertEqual(raw, snapshot)
        self.assertEqual(prepared["channels"], {})
        self.assertEqual(prepared["cron"], {"enabled": False})
        self.assertEqual(prepared["hooks"], {"enabled": False})
        self.assertEqual(prepared["gateway"], {"mode": "local", "port": 19123, "bind": "loopback"})
        plugins = prepared["plugins"]
        self.assertEqual(plugins["load"]["paths"], [str(bundled_todo)])
        self.assertEqual(
            plugins["deny"],
            ["existing-deny", "broken-manifest-ext", "custom-loaded", "third-party-id"],
        )
        self.assertEqual(plugins["allow"], ["parallel", "microclaw-todos"])
        self.assertEqual(sorted(plugins["entries"]), ["microclaw-todos", "parallel"])
        self.assertEqual(plugins["slots"], {"contextEngine": "legacy"})


if __name__ == "__main__":
    unittest.main()
