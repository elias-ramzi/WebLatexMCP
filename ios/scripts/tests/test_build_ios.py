"""Unit tests for the local iOS build automation; no Xcode or device is contacted."""

from __future__ import annotations

import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parent.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import build_ios

PAIRING_URL = "weblatex://pair?v=2&name=Mac&url=http%3A%2F%2F100.64.0.1%3A7798%2Fmcp&code=c0de"


def device(
    name: str = "Test iPhone",
    identifier: str = "device-1",
    udid: str = "UDID-1",
    model: str = "iPhone 17",
    reality: str = "physical",
    pairing: str = "paired",
) -> build_ios.DeviceInfo:
    return build_ios.DeviceInfo(
        name=name,
        identifier=identifier,
        udid=udid,
        model=model,
        platform="iOS",
        reality=reality,
        pairing_state=pairing,
        tunnel_state="connected",
    )


class TestXCConfig(unittest.TestCase):
    def test_parse_and_format_xcconfig(self) -> None:
        parsed = build_ios.parse_xcconfig(
            """
            // Comment
            DEVELOPMENT_TEAM = ABCDE12345 // inline comment
            PRODUCT_BUNDLE_IDENTIFIER = com.example.WebLatexMCP
            #include? "Other.xcconfig"
            """
        )
        self.assertEqual(
            parsed,
            {
                "DEVELOPMENT_TEAM": "ABCDE12345",
                "PRODUCT_BUNDLE_IDENTIFIER": "com.example.WebLatexMCP",
            },
        )
        default = build_ios.format_local_xcconfig(
            team_id="ABCDE12345", bundle_id=build_ios.DEFAULT_BUNDLE_ID
        )
        self.assertEqual(build_ios.parse_xcconfig(default), {"DEVELOPMENT_TEAM": "ABCDE12345"})
        custom = build_ios.format_local_xcconfig(
            team_id="ABCDE12345", bundle_id="com.example.WebLatexMCP"
        )
        self.assertEqual(
            build_ios.parse_xcconfig(custom),
            {
                "DEVELOPMENT_TEAM": "ABCDE12345",
                "PRODUCT_BUNDLE_IDENTIFIER": "com.example.WebLatexMCP",
            },
        )

    def test_generates_local_config_when_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            config_dir = Path(tmp) / "Config"
            config_dir.mkdir()
            local_path = config_dir / "Local.xcconfig"
            base_path = config_dir / "Base.xcconfig"
            base_path.write_text(
                f"PRODUCT_BUNDLE_IDENTIFIER = {build_ios.DEFAULT_BUNDLE_ID}\n",
                encoding="utf-8",
            )
            with (
                mock.patch.object(build_ios, "CONFIG_DIR", config_dir),
                mock.patch.object(build_ios, "LOCAL_XCCONFIG", local_path),
                mock.patch.object(build_ios, "BASE_XCCONFIG", base_path),
                mock.patch.object(build_ios, "resolve_team_id", return_value="ABCDE12345"),
            ):
                result = build_ios.ensure_local_xcconfig()
            self.assertEqual(result, local_path)
            self.assertEqual(
                build_ios.read_xcconfig(local_path),
                {"DEVELOPMENT_TEAM": "ABCDE12345"},
            )

    def test_existing_local_config_is_not_overwritten(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "Local.xcconfig"
            original = "DEVELOPMENT_TEAM = KEEPME1234\nOTHER_SETTING = kept\n"
            path.write_text(original, encoding="utf-8")
            with mock.patch.object(build_ios, "LOCAL_XCCONFIG", path):
                result = build_ios.ensure_local_xcconfig(team_id="NEWTEAM123")
            self.assertEqual(result, path)
            self.assertEqual(path.read_text(encoding="utf-8"), original)

    def test_team_id_validation(self) -> None:
        self.assertEqual(build_ios.resolve_team_id("abcde12345"), "ABCDE12345")
        with self.assertRaises(build_ios.BuildError):
            build_ios.resolve_team_id("short")


class TestSigningDiscovery(unittest.TestCase):
    def test_extracts_ou_and_filters_identity_hashes(self) -> None:
        pem = (
            "-----BEGIN CERTIFICATE-----\nFAKE1\n-----END CERTIFICATE-----\n"
            "-----BEGIN CERTIFICATE-----\nFAKE2\n-----END CERTIFICATE-----\n"
        )
        identity_output = (
            '  1) 1111111111111111111111111111111111111111 "Apple Development: Test (WRONGID123)"\n'
            "     1 valid identities found\n"
        )
        valid_hashes = build_ios.parse_valid_identity_hashes(identity_output)
        outputs = [
            mock.Mock(
                returncode=0,
                stdout=(
                    "sha1 Fingerprint=11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11\n"
                    "subject=UID=FAKE, CN=Apple Development: Test (WRONGID123), OU=REALTEAM01, O=Test\n"
                ),
            ),
            mock.Mock(
                returncode=0,
                stdout=(
                    "sha1 Fingerprint=22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22\n"
                    "subject=UID=OLD, CN=Apple Development: Old (OLDID99999), OU=EXPIRED001, O=Test\n"
                ),
            ),
        ]
        with mock.patch("build_ios.subprocess.run", side_effect=outputs):
            teams = build_ios.extract_team_ids_from_certs(pem, valid_hashes=valid_hashes)
        self.assertEqual(teams, ["REALTEAM01"])

    def test_no_valid_identity_does_not_trust_every_certificate(self) -> None:
        pem = "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n"
        with mock.patch("build_ios.subprocess.run") as run:
            teams = build_ios.extract_team_ids_from_certs(pem, valid_hashes=set())
        self.assertEqual(teams, [])
        run.assert_not_called()


class TestDevices(unittest.TestCase):
    def test_parse_and_select_sole_paired_iphone(self) -> None:
        payload = {
            "result": {
                "devices": [
                    {
                        "identifier": "sim-1",
                        "deviceProperties": {"name": "Simulator"},
                        "hardwareProperties": {
                            "udid": "SIM-UDID",
                            "marketingName": "iPhone 17",
                            "platform": "iOS",
                            "reality": "simulated",
                        },
                        "connectionProperties": {"pairingState": "paired"},
                    },
                    {
                        "identifier": "physical-1",
                        "deviceProperties": {"name": "Work Phone"},
                        "hardwareProperties": {
                            "udid": "WORK-UDID",
                            "marketingName": "iPhone 15",
                            "platform": "iOS",
                            "reality": "physical",
                        },
                        "connectionProperties": {
                            "pairingState": "paired",
                            "tunnelState": "connected",
                        },
                    },
                ]
            }
        }
        devices = build_ios.parse_devicectl_devices(payload)
        self.assertEqual(build_ios.select_device(devices).udid, "WORK-UDID")
        self.assertEqual(build_ios.select_device(devices, "Work Phone").udid, "WORK-UDID")
        with self.assertRaises(build_ios.BuildError):
            build_ios.select_device(devices, "missing")

    def test_multiple_phones_require_an_explicit_choice(self) -> None:
        phones = [device("A", "1", "U1"), device("B", "2", "U2", model="iPhone 15")]
        with self.assertRaises(build_ios.BuildError):
            build_ios.select_device(phones)
        self.assertEqual(build_ios.select_device(phones, "B").udid, "U2")

    def test_duplicate_name_or_model_requires_a_unique_identifier(self) -> None:
        phones = [
            device("Same name", "1", "U1", model="iPhone 17"),
            device("Same name", "2", "U2", model="iPhone 17"),
        ]
        for selector in ["Same name", "iPhone 17"]:
            with self.subTest(selector=selector), self.assertRaises(build_ios.BuildError):
                build_ios.select_device(phones, selector)
        self.assertEqual(build_ios.select_device(phones, "U2").udid, "U2")
        self.assertEqual(build_ios.select_device(phones, "2").udid, "U2")

    def test_unpaired_phone_is_not_selected(self) -> None:
        with self.assertRaises(build_ios.BuildError):
            build_ios.select_device([device(pairing="unpaired")])


class TestBuildCommands(unittest.TestCase):
    def test_simulator_command_is_unsigned(self) -> None:
        cmd = build_ios.build_xcode_cmd(
            simulator=True,
            configuration="Debug",
            team_id=None,
            bundle_id=None,
            build_number="42",
        )
        self.assertIn("iphonesimulator", cmd)
        self.assertIn("CODE_SIGNING_ALLOWED=NO", cmd)
        self.assertIn("CURRENT_PROJECT_VERSION=42", cmd)
        self.assertNotIn("-allowProvisioningUpdates", cmd)

    def test_device_command_has_destination_and_signing_overrides(self) -> None:
        cmd = build_ios.build_xcode_cmd(
            simulator=False,
            configuration="Release",
            team_id="REALTEAM01",
            bundle_id="com.example.WebLatexMCP",
            build_number="43",
            device_udid="UDID-1",
        )
        self.assertIn("iphoneos", cmd)
        self.assertIn("-allowProvisioningUpdates", cmd)
        self.assertIn("platform=iOS,id=UDID-1", cmd)
        self.assertIn("DEVELOPMENT_TEAM=REALTEAM01", cmd)
        self.assertIn("PRODUCT_BUNDLE_IDENTIFIER=com.example.WebLatexMCP", cmd)
        self.assertEqual(cmd[-1], "build")


class TestBuildNumber(unittest.TestCase):
    def test_reads_git_commit_count(self) -> None:
        completed = subprocess.CompletedProcess([], 0, "42\n", "")
        with mock.patch("build_ios._run", return_value=completed):
            self.assertEqual(build_ios.compute_build_number(), "42")

    def test_git_failure_is_not_silently_build_one(self) -> None:
        completed = subprocess.CompletedProcess([], 1, "", "not a git repository")
        with (
            mock.patch("build_ios._run", return_value=completed),
            self.assertRaises(build_ios.BuildError),
        ):
            build_ios.compute_build_number()


class TestPairingHandoff(unittest.TestCase):
    def test_normalizes_and_validates_pairing_links(self) -> None:
        self.assertEqual(build_ios.normalize_pairing_url(f"  {PAIRING_URL}\n"), PAIRING_URL)
        self.assertIsNone(build_ios.normalize_pairing_url("  "))
        for value in ["https://example.org", "weblatex://pair?code=bad link", "weblatex://pair?code=x\nbad"]:
            with self.subTest(value=value), self.assertRaises(build_ios.BuildError):
                build_ios.normalize_pairing_url(value)

    def test_extracts_plain_link_after_ansi_qr(self) -> None:
        output = "\x1b[38;5;16m██\x1b[0m\n" + PAIRING_URL + "\n"
        self.assertEqual(build_ios.extract_pairing_url(output), PAIRING_URL)
        with self.assertRaises(build_ios.BuildError):
            build_ios.extract_pairing_url(PAIRING_URL + "\n" + PAIRING_URL.replace("c0de", "other"))

    def test_redaction_removes_pairing_credentials(self) -> None:
        self.assertNotIn(PAIRING_URL, build_ios.redact(f"failed: {PAIRING_URL}"))
        self.assertNotIn(PAIRING_URL, build_ios.redact(f"failed: {PAIRING_URL}", [PAIRING_URL]))

    def test_launch_passes_link_as_app_process_environment(self) -> None:
        completed = subprocess.CompletedProcess([], 0, "", "")
        with mock.patch("build_ios._run", return_value=completed) as run:
            build_ios.launch_on_device(device(), build_ios.DEFAULT_BUNDLE_ID, pairing_url=PAIRING_URL)
        cmd = run.call_args.args[0]
        self.assertEqual(cmd[-1], build_ios.DEFAULT_BUNDLE_ID)
        self.assertNotIn("-e", cmd)
        self.assertTrue(all(PAIRING_URL not in argument for argument in cmd))
        self.assertEqual(run.call_args.kwargs["pairing_handoff"], PAIRING_URL)

    def test_child_environment_scrubs_ambient_secrets_and_marks_handoff(self) -> None:
        prefixed_key = build_ios.DEVICECTL_CHILD_PREFIX + build_ios.PAIRING_URL_ENV
        ambient = {
            build_ios.PAIRING_URL_ENV: PAIRING_URL,
            prefixed_key: "ambient-value",
            "OTHER_SETTING": "kept",
        }
        scrubbed = build_ios.child_environment(["xcrun", "devicectl"], ambient)
        self.assertNotIn(build_ios.PAIRING_URL_ENV, scrubbed)
        self.assertNotIn(prefixed_key, scrubbed)
        self.assertEqual(scrubbed["OTHER_SETTING"], "kept")
        handed_off = build_ios.child_environment(
            ["xcrun", "devicectl"], ambient, pairing_handoff=PAIRING_URL
        )
        self.assertEqual(handed_off[prefixed_key], PAIRING_URL)
        self.assertNotIn(build_ios.PAIRING_URL_ENV, handed_off)

    def test_xcode_config_override_is_refused_and_scrubbed_elsewhere(self) -> None:
        with self.assertRaises(build_ios.BuildError):
            build_ios.child_environment(
                ["xcodebuild"], {"XCODE_XCCONFIG_FILE": "/tmp/override.xcconfig"}
            )
        scrubbed = build_ios.child_environment(
            ["git"], {"XCODE_XCCONFIG_FILE": "/tmp/override.xcconfig"}
        )
        self.assertNotIn("XCODE_XCCONFIG_FILE", scrubbed)

    def test_launch_error_does_not_echo_pairing_link(self) -> None:
        completed = subprocess.CompletedProcess([], 1, "", f"failed for {PAIRING_URL}")
        with (
            mock.patch("build_ios._run", return_value=completed),
            self.assertRaises(build_ios.BuildError) as raised,
        ):
            build_ios.launch_on_device(device(), build_ios.DEFAULT_BUNDLE_ID, pairing_url=PAIRING_URL)
        self.assertNotIn(PAIRING_URL, str(raised.exception))

    def test_automatic_pairing_requires_explicit_workspace(self) -> None:
        with (
            mock.patch.dict(os.environ, {}, clear=True),
            self.assertRaises(build_ios.BuildError),
        ):
            build_ios.request_pairing_url(None)

    def test_workspace_rules_preserve_cli_sentinel_and_relative_paths(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(build_ios.BuildError):
                build_ios.normalize_workspace("cwd")
            self.assertEqual(
                build_ios.normalize_workspace("relative-workspace"),
                os.path.join(str(build_ios.REPO_ROOT), "relative-workspace"),
            )
            self.assertEqual(build_ios.normalize_workspace("~"), str(Path.home()))
            self.assertEqual(
                build_ios.normalize_workspace("~//nested"),
                os.path.abspath(str(Path.home()) + "//nested"),
            )
        with (
            mock.patch.dict(os.environ, {"WEB_LATEX_MCP_WORKSPACE": "/tmp/not-used"}),
            self.assertRaises(build_ios.BuildError),
        ):
            build_ios.normalize_workspace("")

    def test_automatic_pairing_uses_selected_workspace_without_printing_link(self) -> None:
        completed = subprocess.CompletedProcess([], 0, PAIRING_URL + "\n", "")
        with (
            mock.patch("build_ios.shutil.which", return_value="/usr/bin/npm"),
            mock.patch("build_ios._run", return_value=completed) as run,
        ):
            result = build_ios.request_pairing_url("/tmp/wlm-iphone-ws")
        self.assertEqual(result, PAIRING_URL)
        self.assertEqual(run.call_args.kwargs["cwd"], build_ios.REPO_ROOT)
        self.assertEqual(
            run.call_args.kwargs["env"]["WEB_LATEX_MCP_WORKSPACE"],
            "/tmp/wlm-iphone-ws",
        )


class TestGuardedCommands(unittest.TestCase):
    def test_pairing_url_argv_option_is_removed_and_errors_are_redacted(self) -> None:
        parser = build_ios.build_parser()
        for command in ["install", "configure"]:
            stderr = io.StringIO()
            with (
                self.subTest(command=command),
                mock.patch("sys.stderr", stderr),
                self.assertRaises(SystemExit) as raised,
            ):
                parser.parse_args([command, "--pairing-url", PAIRING_URL])
            self.assertEqual(raised.exception.code, 2)
            self.assertNotIn(PAIRING_URL, stderr.getvalue())

    def test_test_commands_use_the_guarded_runner(self) -> None:
        completed = subprocess.CompletedProcess([], 0, "", "")
        with mock.patch("build_ios._run", return_value=completed) as run:
            self.assertEqual(build_ios.cmd_test(mock.Mock()), 0)
        self.assertEqual(run.call_count, 3)
        self.assertIn("unittest", run.call_args_list[0].args[0])
        self.assertEqual(
            run.call_args_list[1].args[0][-1],
            str(build_ios.PROJECT_PATH / "project.pbxproj"),
        )
        self.assertTrue(all(call.kwargs["cwd"] == build_ios.IOS_DIR for call in run.call_args_list))

        args = build_ios.build_parser().parse_args(["test-sim"])
        with mock.patch("build_ios._run", return_value=completed) as run:
            self.assertEqual(build_ios.cmd_test_sim(args), 0)
        command = run.call_args.args[0]
        self.assertEqual(command[0], "xcodebuild")
        self.assertIn("test", command)
        self.assertFalse(run.call_args.kwargs["capture"])


class TestForwardingIsolation(unittest.TestCase):
    def test_test_sim_scrubs_every_forwarding_prefix(self) -> None:
        args = build_ios.build_parser().parse_args(["test-sim"])
        ambient = {build_ios.PAIRING_URL_ENV: PAIRING_URL}
        ambient.update(
            {
                prefix + build_ios.PAIRING_URL_ENV: PAIRING_URL
                for prefix in build_ios.FORWARDING_PREFIXES
            }
        )
        completed = subprocess.CompletedProcess([], 0, "", "")
        with (
            mock.patch.dict(os.environ, ambient, clear=True),
            mock.patch("build_ios.subprocess.run", return_value=completed) as run,
        ):
            self.assertEqual(build_ios.cmd_test_sim(args), 0)
        child_env = run.call_args.kwargs["env"]
        for key in ambient:
            self.assertNotIn(key, child_env)
        self.assertEqual(run.call_args.args[0][0], "xcodebuild")


if __name__ == "__main__":
    unittest.main()
