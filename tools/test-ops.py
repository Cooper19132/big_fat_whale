"""Local regression tests for the maintenance scripts."""

import importlib.util
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class OpsTest(unittest.TestCase):
    def setUp(self):
        self.workspace = tempfile.TemporaryDirectory()
        self.addCleanup(self.workspace.cleanup)
        self.temp = Path(self.workspace.name)
        self.env = {**os.environ, "PATH": f"{self.temp}:{os.environ['PATH']}"}

    def stub(self, name, code):
        script = self.temp / name
        script.write_text("#!/bin/sh\n" + code)
        script.chmod(0o700)
        return script

    def run_script(self, name, *args):
        return subprocess.run(
            ["bash", str(ROOT / name), *args],
            env=self.env, capture_output=True, text=True, timeout=10,
        )

    def test_notification_only_deduplicates_success(self):
        self.stub("curl", 'printf "%s\n%03d" "$MOCK_RESPONSE" "$MOCK_STATUS"\nprintf "hit\\n" >> "$MOCK_CALLS"\n')
        self.env.update(
            NOTIFY_DIR=str(self.temp / "notify"),
            NOTIFY_CONFIG=str(self.temp / "missing.env"),
            NOTIFY_GITHUB_TOKEN_FILE=str(self.temp / "missing.token"),
            WEBHOOK_URL="https://qyapi.weixin.qq.com/test",
            MOCK_CALLS=str(self.temp / "calls"),
            MOCK_STATUS="200",
            MOCK_RESPONSE='{"errcode":123}',
        )
        self.assertNotEqual(self.run_script("notify.sh", "测试", '引号"\n换行').returncode, 0)
        self.env["MOCK_RESPONSE"] = '{"errcode":0}'
        self.assertEqual(self.run_script("notify.sh", "测试", '引号"\n换行').returncode, 0)
        self.assertEqual(self.run_script("notify.sh", "测试", '引号"\n换行').returncode, 0)
        self.assertEqual((self.temp / "calls").read_text().splitlines(), ["hit", "hit"])

    def test_health_requires_protocol_status_and_login(self):
        self.stub("ss", 'printf "LISTEN 0 32 127.0.0.1:3001 0.0.0.0:*\\n"\n')
        self.stub("curl", '''
case "$*" in
  *get_status*) printf '%s\n200' '{"status":"ok","retcode":0,"data":{"online": true}}';;
  *get_login_info*) printf '%s\n200' "$MOCK_LOGIN";;
  *) exit 2;;
esac
''')
        self.env.update(HEALTH_WATCH_DIR=str(self.temp), HEALTH_NOTIFY=str(self.temp / "notify-mock"),
                        MOCK_LOGIN='{"status":"failed","retcode":1,"data":null}')
        self.stub("notify-mock", 'printf "%s\\n" "$1" >> "$HEALTH_WATCH_DIR/alerts"\n')
        self.assertEqual(self.run_script("health-watch.sh").returncode, 0)
        self.assertEqual(self.run_script("health-watch.sh").returncode, 0)
        self.assertFalse(json.loads((self.temp / "health.json").read_text())["online"])
        self.env["MOCK_LOGIN"] = '{"status":"ok","retcode":0,"data":{"user_id":123}}'
        self.assertEqual(self.run_script("health-watch.sh").returncode, 0)
        self.assertTrue(json.loads((self.temp / "health.json").read_text())["online"])
        self.assertEqual((self.temp / "alerts").read_text().splitlines(), ["小鲸鱼掉线", "小鲸鱼已恢复"])

    def test_billing_credentials(self):
        spec = importlib.util.spec_from_file_location("billing", ROOT / "usage-watch.py")
        billing = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(billing)
        config = {"api": {"baseUrl": "https://other.example/v1", "apiKey": "test-key"}}
        self.assertEqual(billing.billing_key(config, {}), "")
        for url in ["https://api.deepseek.com.evil.example/v1", "http://api.deepseek.com"]:
            config["api"]["baseUrl"] = url
            self.assertEqual(billing.billing_key(config, {}), "")
        config["api"]["baseUrl"] = "https://api.deepseek.com/v1"
        self.assertEqual(billing.billing_key(config, {}), "test-key")
        self.assertEqual(billing.billing_key(config, {"DEEPSEEK_BILLING_KEY": "billing-key"}), "billing-key")

    def test_offline_restore_verifies_archive_before_using_it(self):
        agent = self.temp / "agent"
        staged_agent = self.temp / "recorded"
        vendor = self.temp / "vendor"
        for folder in [agent / "src", agent / "data", staged_agent / "node_modules" / "test-dep", vendor]:
            folder.mkdir(parents=True)
        (agent / "package.json").write_text('{"dependencies":{"test-dep":"1.0.0"}}')
        (agent / "package-lock.json").write_text('{"name":"current"}')
        (agent / "data" / "config.json").write_text('{"keep":true}')
        for name in ["server", "orchestrator", "tools"]:
            (agent / "src" / f"{name}.js").write_text("")
        (staged_agent / "node_modules" / "test-dep" / "index.js").write_text("")
        (staged_agent / "package-lock.json").write_text('{"name":"old"}')
        self.env.update(RESTORE_AGENT_DIR=str(agent), RESTORE_VENDOR_DIR=str(vendor))
        missing = self.run_script("tools/restore-offline.sh")
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn("--online", missing.stderr)
        archive = vendor / "qq-agent-node_modules-fixture.tar.gz"
        sidecar = archive.with_name(archive.name + ".sha256")

        def create_snapshot():
            with tarfile.open(archive, "w:gz") as tar:
                for name in ["node_modules", "package-lock.json"]:
                    tar.add(staged_agent / name, arcname=name)

        create_snapshot()
        sidecar.write_text("0" * 64)
        wrong_hash = self.run_script("tools/restore-offline.sh")
        self.assertNotEqual(wrong_hash.returncode, 0)
        self.assertIn("SHA-256", wrong_hash.stderr)
        self.assertFalse((agent / "node_modules").exists())

        sidecar.write_text(hashlib.sha256(archive.read_bytes()).hexdigest())
        wrong_lock = self.run_script("tools/restore-offline.sh")
        self.assertNotEqual(wrong_lock.returncode, 0)
        self.assertIn("锁文件不匹配", wrong_lock.stderr)
        self.assertFalse((agent / "node_modules").exists())

        (staged_agent / "package-lock.json").write_bytes((agent / "package-lock.json").read_bytes())
        create_snapshot()
        sidecar.write_text(hashlib.sha256(archive.read_bytes()).hexdigest() + "  /original/server/path\n")
        restore = self.run_script("tools/restore-offline.sh")
        self.assertEqual(restore.returncode, 0, restore.stderr)
        self.assertTrue((agent / "node_modules" / "test-dep" / "index.js").is_file())
        self.assertEqual((agent / "data" / "config.json").read_text(), '{"keep":true}')

    def test_release_staging_uses_locked_dependencies_and_preserves_state(self):
        source = self.temp / "source"
        stage = self.temp / "stage"
        for directory in [source / "src", source / "ui", source / "data", stage]:
            directory.mkdir(parents=True)
        for name in ["server", "orchestrator", "tools"]:
            (source / "src" / f"{name}.js").write_text("")
        (source / "package.json").write_text('{"dependencies":{}}')
        (source / "package-lock.json").write_text('{"packages":{}}')
        (source / "data" / "config.json").write_text('{"example":true}')
        self.stub("npm", 'printf "%s\\n" "$*" >> "$MOCK_CALLS"\nexit "$MOCK_EXIT"\n')
        self.env.update(MOCK_CALLS=str(self.temp / "calls"), MOCK_EXIT="1")
        bad = self.run_script("tools/stage-agent-release.sh", str(source), str(stage))
        self.assertNotEqual(bad.returncode, 0)
        self.assertNotIn("install ", (self.temp / "calls").read_text())

        next_stage = self.temp / "next"
        next_stage.mkdir()
        self.env["MOCK_EXIT"] = "0"
        good = self.run_script("tools/stage-agent-release.sh", str(source), str(next_stage))
        self.assertEqual(good.returncode, 0, good.stderr)
        self.assertFalse((next_stage / "data").exists())
        self.assertEqual((next_stage / "package-lock.json").read_bytes(), (source / "package-lock.json").read_bytes())

    def test_runtime_restore_keeps_original_until_binary_matches_manifest(self):
        agent = self.temp / "runtime-agent"
        vendor = self.temp / "runtime-vendor"
        live = self.temp / "live"
        recorded = self.temp / "recorded-qq"
        napcat = recorded / "resources" / "app" / "app_launcher" / "napcat"
        for folder in [agent / "src", vendor, live / "QQ", napcat]:
            folder.mkdir(parents=True)
        (agent / "package.json").write_text('{"dependencies":{}}')
        (agent / "package-lock.json").write_text('{}')
        for name in ["server", "orchestrator", "tools"]:
            (agent / "src" / f"{name}.js").write_text("")
        (live / "QQ" / "qq").write_text("original")
        (recorded / "qq").write_text("replacement")
        (napcat / "napcat.mjs").write_text("fixture")
        archive = vendor / "qq-fixture.tar.zst"
        with tarfile.open(archive, "w") as tar:
            tar.add(recorded, arcname="QQ")
        checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
        archive.with_name(archive.name + ".sha256").write_text(checksum)
        manifest = vendor / "manifest-fixture.txt"
        self.stub("id", 'printf "0\\n"\n')
        self.stub("zstd", 'for input in "$@"; do :; done\ncat "$input"\n')
        self.stub("systemctl", "exit 3\n")
        self.env.update(RESTORE_AGENT_DIR=str(agent), RESTORE_VENDOR_DIR=str(vendor), RESTORE_NAPCAT_DIR=str(live))

        def write_manifest(binary_sha):
            manifest.write_text(
                f"qq_package: {archive.name}\nqq_package_sha256: {checksum}\n"
                f"qq_sha256: {binary_sha}\nnapcat.mjs_sha256: "
                f"{hashlib.sha256((napcat / 'napcat.mjs').read_bytes()).hexdigest()}\n",
            )

        write_manifest("0" * 64)
        rejected = self.run_script("tools/restore-offline.sh", "--with-qq")
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn("运行时与清单不匹配", rejected.stderr)
        self.assertEqual((live / "QQ" / "qq").read_text(), "original")

        write_manifest(hashlib.sha256((recorded / "qq").read_bytes()).hexdigest())
        restored = self.run_script("tools/restore-offline.sh", "--with-qq")
        self.assertEqual(restored.returncode, 0, restored.stderr)
        self.assertEqual((live / "QQ" / "qq").read_text(), "replacement")
        self.assertEqual(next(live.glob(".qq-previous.*/QQ/qq")).read_text(), "original")


if __name__ == "__main__":
    unittest.main()
