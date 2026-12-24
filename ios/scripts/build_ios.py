#!/usr/bin/env python3
"""Automate the local WebLatexMCP iOS build, install, and launch loop.

Python 3.10+ standard library only. Signing and device selection are local to this Mac;
Local.xcconfig, DerivedData, pairing links, and device identifiers are never written to git.
A pairing link passed at launch is only offered to the existing Swift confirmation UI: this
script never approves a pairing itself.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
IOS_DIR = SCRIPT_DIR.parent
REPO_ROOT = IOS_DIR.parent
PROJECT_PATH = IOS_DIR / "WebLatexMCP.xcodeproj"
SCHEME = "WebLatexMCP"
CONFIG_DIR = IOS_DIR / "Config"
BASE_XCCONFIG = CONFIG_DIR / "Base.xcconfig"
LOCAL_XCCONFIG = CONFIG_DIR / "Local.xcconfig"
DERIVED_DATA = IOS_DIR / "DerivedData"
DEFAULT_BUNDLE_ID = "io.github.elias-ramzi.weblatexmcp"
PAIRING_URL_ENV = "WEB_LATEX_MCP_PAIRING_URL"
PAIRING_SCHEME_PREFIX = "weblatex://pair?"
DEVICECTL_CHILD_PREFIX = "DEVICECTL_CHILD_"
FORWARDING_PREFIXES = (DEVICECTL_CHILD_PREFIX, "TEST_RUNNER_", "SIMCTL_CHILD_")
XCODE_XCCONFIG_ERROR = (
    "XCODE_XCCONFIG_FILE is set; unset it before running the iOS helper so it "
    "cannot override the resolved team, bundle ID, or build number."
)
DEFAULT_TIMEOUT_SECONDS = 60
XCODEBUILD_TIMEOUT_SECONDS = 1800
DEVICECTL_LIST_TIMEOUT_SECONDS = 30
DEVICECTL_INSTALL_TIMEOUT_SECONDS = 300
DEVICECTL_LAUNCH_TIMEOUT_SECONDS = 60
TAILSCALE_CANDIDATES = (
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "tailscale",
)
PEM_BLOCK_RE = re.compile(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", re.DOTALL)
IDENTITY_HASH_RE = re.compile(r"^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+\"([^\"]+)\"", re.MULTILINE)
OU_RE = re.compile(r"(?:^|[,/])\s*OU\s*=\s*([A-Z0-9]{10})(?=\s|$|[,/])")
SHA1_RE = re.compile(r"sha1\s+Fingerprint=([0-9A-Fa-f:]+)", re.IGNORECASE)
XCCONFIG_LINE_RE = re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$")
TEAM_ID_RE = re.compile(r"^[A-Z0-9]{10}$")
BUNDLE_ID_RE = re.compile(r"^[A-Za-z0-9.-]+$")
ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_TRAILING_URL_PUNCT = ").,\"';:`>]}"
PAIRING_URL_RE = re.compile(r"weblatex://pair\?[^\s\x1b\"')<>`\]}]+", re.IGNORECASE)
PAIRING_URL_JSON_RE = re.compile(
    r"weblatex:\\/\\/pair\\?\?[^\s\x1b\"')<>`\]}]+",
    re.IGNORECASE,
)
SENSITIVE_ARGV_RE = re.compile(r"(--pairing-url(?:=|\s+))[^\s]+", re.IGNORECASE)


class BuildError(Exception):
    """An actionable error shown without a traceback."""


@dataclass(frozen=True)
class DeviceInfo:
    name: str
    identifier: str
    udid: str
    model: str
    platform: str
    reality: str
    pairing_state: str
    tunnel_state: str

    @property
    def target_id(self) -> str:
        return self.udid or self.identifier

    @property
    def is_physical_ios(self) -> bool:
        return (
            self.reality == "physical"
            and self.platform.lower() == "ios"
            and "iphone" in self.model.lower()
        )

    @property
    def is_paired(self) -> bool:
        return self.pairing_state.lower() == "paired"


def child_environment(
    cmd: list[str],
    env: dict[str, str] | None = None,
    *,
    pairing_handoff: str | None = None,
) -> dict[str, str]:
    """Isolate child processes from ambient credentials and Xcode overrides.

    devicectl forwards DEVICECTL_CHILD_-prefixed variables to the launched app and
    strips the prefix. Using that channel keeps a pairing link out of argv. Every
    other child gets no pairing variable, including one inherited through TEST_RUNNER_ or
    SIMCTL_CHILD_ forwarding channels.
    """
    child = dict(os.environ if env is None else env)
    child.pop(PAIRING_URL_ENV, None)
    xcode_override = child.pop("XCODE_XCCONFIG_FILE", None)
    for key in list(child):
        if any(key.startswith(prefix) for prefix in FORWARDING_PREFIXES):
            del child[key]
    is_xcodebuild = bool(cmd) and Path(cmd[0]).name == "xcodebuild"
    if is_xcodebuild and xcode_override:
        raise BuildError(XCODE_XCCONFIG_ERROR)
    if pairing_handoff is not None:
        normalized = normalize_pairing_url(pairing_handoff)
        if normalized is not None:
            child[DEVICECTL_CHILD_PREFIX + PAIRING_URL_ENV] = normalized
    return child


def _run(
    cmd: list[str],
    *,
    capture: bool = True,
    env: dict[str, str] | None = None,
    cwd: Path | None = None,
    pairing_handoff: str | None = None,
    input: str | None = None,
    timeout: float | None = DEFAULT_TIMEOUT_SECONDS,
) -> subprocess.CompletedProcess[str]:
    child_env = child_environment(cmd, env, pairing_handoff=pairing_handoff)
    try:
        return subprocess.run(
            cmd,
            input=input,
            text=True,
            capture_output=capture,
            env=child_env,
            cwd=cwd,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        stdout = exc.stdout if isinstance(exc.stdout, str) else ""
        stderr = exc.stderr if isinstance(exc.stderr, str) else ""
        detail = f"Command timed out after {timeout}s."
        combined_err = f"{stderr}\n{detail}".strip() if stderr else detail
        return subprocess.CompletedProcess(cmd, 124, stdout, combined_err)
    except OSError as exc:
        return subprocess.CompletedProcess(cmd, 127, "", str(exc))


def _detail(proc: subprocess.CompletedProcess[str]) -> str:
    return (proc.stderr or proc.stdout or "").strip()


def _replace_url_match(match: re.Match[str]) -> str:
    raw = match.group(0)
    stripped = raw.rstrip(_TRAILING_URL_PUNCT)
    trailing = raw[len(stripped) :]
    return "<redacted-pairing-link>" + trailing


def redact(text: str, secrets: list[str | None] | None = None) -> str:
    """Remove pairing credentials before including command output in an error."""
    result = ANSI_RE.sub("", text)
    result = SENSITIVE_ARGV_RE.sub(r"\1<redacted>", result)
    result = PAIRING_URL_RE.sub(_replace_url_match, result)
    result = PAIRING_URL_JSON_RE.sub(_replace_url_match, result)
    for secret in secrets or []:
        if secret:
            result = result.replace(secret, "<redacted>")
    return result


def parse_xcconfig(text: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw_line in text.splitlines():
        line = raw_line.split("//", 1)[0].strip()
        if not line or line.startswith("#"):
            continue
        match = XCCONFIG_LINE_RE.match(line)
        if match:
            values[match.group(1)] = match.group(2).strip()
    return values


def read_xcconfig(path: Path) -> dict[str, str]:
    if not path.is_file():
        return {}
    try:
        return parse_xcconfig(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise BuildError(f"Cannot read {path}: {exc}") from exc


def format_local_xcconfig(*, team_id: str, bundle_id: str | None = None) -> str:
    lines = [
        "// Local machine signing overrides (gitignored). Generated by build_ios.py.",
        f"DEVELOPMENT_TEAM = {team_id}",
    ]
    if bundle_id and bundle_id != DEFAULT_BUNDLE_ID:
        lines.append(f"PRODUCT_BUNDLE_IDENTIFIER = {bundle_id}")
    return "\n".join(lines) + "\n"


def parse_valid_identity_hashes(find_identity_output: str) -> set[str]:
    return {match.group(1).upper() for match in IDENTITY_HASH_RE.finditer(find_identity_output)}


def split_pem_blocks(pem_text: str) -> list[str]:
    return PEM_BLOCK_RE.findall(pem_text)


def extract_team_ids_from_certs(
    pem_text: str,
    *,
    valid_hashes: set[str],
) -> list[str]:
    """Read Team IDs from the certificate OU, filtered by valid identity hashes."""
    if not valid_hashes:
        return []
    found: list[str] = []
    seen: set[str] = set()
    for block in split_pem_blocks(pem_text):
        proc = _run(
            ["openssl", "x509", "-noout", "-fingerprint", "-sha1", "-subject"],
            input=block,
        )
        if proc.returncode != 0:
            continue
        output = proc.stdout
        fingerprint = SHA1_RE.search(output)
        if not fingerprint:
            continue
        digest = fingerprint.group(1).replace(":", "").upper()
        if digest not in valid_hashes:
            continue
        ou_match = OU_RE.search(output)
        if ou_match and ou_match.group(1) not in seen:
            team_id = ou_match.group(1)
            seen.add(team_id)
            found.append(team_id)
    return found


def detect_team_ids() -> list[str]:
    identity = _run(["security", "find-identity", "-v", "-p", "codesigning"])
    if identity.returncode != 0:
        return []
    valid_hashes = parse_valid_identity_hashes(identity.stdout or "")
    if not valid_hashes:
        return []
    certificates = _run(["security", "find-certificate", "-a", "-c", "Apple Development", "-p"])
    if certificates.returncode != 0 or not (certificates.stdout or "").strip():
        return []
    return extract_team_ids_from_certs(certificates.stdout or "", valid_hashes=valid_hashes)


def resolve_team_id(cli_team: str | None = None, *, ignore_local_config: bool = False) -> str:
    candidate = cli_team
    if candidate is None:
        candidate = os.environ.get("DEVELOPMENT_TEAM", "").strip() or None
    if candidate is None and not ignore_local_config:
        candidate = read_xcconfig(LOCAL_XCCONFIG).get("DEVELOPMENT_TEAM", "").strip() or None
    if candidate is not None:
        team = candidate.strip().upper()
        if not TEAM_ID_RE.match(team):
            raise BuildError(f"Invalid Apple Team ID {candidate!r}; expected 10 letters/digits.")
        return team

    detected = detect_team_ids()
    if len(detected) == 1:
        return detected[0]
    if len(detected) > 1:
        raise BuildError(
            "Multiple Apple Developer teams found ("
            + ", ".join(detected)
            + "). Pass --team <TEAM_ID> or set DEVELOPMENT_TEAM."
        )
    raise BuildError(
        "No Apple Development signing identity found. Sign in once in Xcode → Settings → Accounts, "
        "or pass --team <TEAM_ID>."
    )


def resolve_bundle_id(cli_bundle_id: str | None = None) -> str:
    candidate = cli_bundle_id
    if candidate is None:
        candidate = read_xcconfig(LOCAL_XCCONFIG).get("PRODUCT_BUNDLE_IDENTIFIER") or None
    if candidate is None:
        candidate = read_xcconfig(BASE_XCCONFIG).get("PRODUCT_BUNDLE_IDENTIFIER") or DEFAULT_BUNDLE_ID
    bundle_id = candidate.strip()
    if not bundle_id or not BUNDLE_ID_RE.match(bundle_id):
        raise BuildError(f"Invalid bundle identifier {candidate!r}.")
    return bundle_id


def ensure_local_xcconfig(
    *,
    team_id: str | None = None,
    bundle_id: str | None = None,
    force: bool = False,
) -> Path:
    """Create local signing config without overwriting an existing user's file."""
    if LOCAL_XCCONFIG.is_symlink():
        raise BuildError(
            f"Refusing to use symlinked local config at {LOCAL_XCCONFIG}; "
            "replace it with a regular file."
        )
    if LOCAL_XCCONFIG.is_file() and not force:
        return LOCAL_XCCONFIG
    resolved_team = resolve_team_id(team_id, ignore_local_config=force)
    resolved_bundle = resolve_bundle_id(bundle_id)
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    if LOCAL_XCCONFIG.is_symlink():
        raise BuildError(f"Refusing to write to symlinked local config at {LOCAL_XCCONFIG}.")
    LOCAL_XCCONFIG.write_text(
        format_local_xcconfig(team_id=resolved_team, bundle_id=resolved_bundle),
        encoding="utf-8",
    )
    return LOCAL_XCCONFIG


def parse_devicectl_devices(payload: dict[str, Any]) -> list[DeviceInfo]:
    result = payload.get("result") or {}
    raw_devices = result.get("devices") or []
    devices: list[DeviceInfo] = []
    for item in raw_devices:
        if not isinstance(item, dict):
            continue
        props = item.get("deviceProperties") or {}
        hardware = item.get("hardwareProperties") or {}
        connection = item.get("connectionProperties") or {}
        devices.append(
            DeviceInfo(
                name=str(props.get("name") or ""),
                identifier=str(item.get("identifier") or ""),
                udid=str(hardware.get("udid") or ""),
                model=str(hardware.get("marketingName") or hardware.get("productType") or ""),
                platform=str(hardware.get("platform") or ""),
                reality=str(hardware.get("reality") or "").lower(),
                pairing_state=str(connection.get("pairingState") or ""),
                tunnel_state=str(connection.get("tunnelState") or ""),
            )
        )
    return devices


def list_devices() -> list[DeviceInfo]:
    with tempfile.NamedTemporaryFile(suffix=".json", delete=False) as tmp:
        json_path = Path(tmp.name)
    try:
        proc = _run(
            [
                "xcrun",
                "devicectl",
                "list",
                "devices",
                "--timeout",
                str(DEVICECTL_LIST_TIMEOUT_SECONDS),
                "--json-output",
                str(json_path),
            ],
            timeout=DEVICECTL_LIST_TIMEOUT_SECONDS + 15,
        )
        if proc.returncode != 0:
            raise BuildError(f"Could not list devices with devicectl: {_detail(proc)}")
        try:
            payload = json.loads(json_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise BuildError(f"devicectl returned unreadable JSON: {exc}") from exc
        return parse_devicectl_devices(payload)
    finally:
        json_path.unlink(missing_ok=True)


def select_device(devices: list[DeviceInfo], requested: str | None = None) -> DeviceInfo:
    candidates = [device for device in devices if device.is_physical_ios and device.is_paired and device.target_id]
    if requested is not None:
        needle = requested.strip().lower()
        if not needle:
            raise BuildError("The device selector is empty; pass a name, model, UDID, or identifier.")
        matches = [
            device
            for device in candidates
            if needle
            in {
                device.name.lower(),
                device.udid.lower(),
                device.identifier.lower(),
                device.model.lower(),
            }
        ]
        if len(matches) == 1:
            return matches[0]
        if not matches:
            raise BuildError(
                f"No paired physical iPhone matches {requested!r}. Run `make -C ios doctor` to list devices."
            )
        raise BuildError(
            f"Multiple paired iPhones match {requested!r}; pass a unique UDID or identifier."
        )
    if not candidates:
        raise BuildError(
            "No paired physical iPhone found. Connect and unlock it, trust this Mac, and enable Developer Mode."
        )
    if len(candidates) == 1:
        return candidates[0]
    names = ", ".join(f"{device.name} ({device.model})" for device in candidates)
    raise BuildError(f"Multiple paired iPhones found ({names}). Pass --device <name|UDID>.")


def compute_build_number() -> str:
    proc = _run(["git", "-C", str(REPO_ROOT), "rev-list", "--count", "HEAD"])
    value = (proc.stdout or "").strip()
    if proc.returncode != 0 or not value.isdigit() or int(value) < 1:
        detail = _detail(proc)
        raise BuildError(
            "Could not compute a positive CURRENT_PROJECT_VERSION from `git rev-list --count HEAD`. "
            "Run the helper from a git checkout with at least one commit"
            + (f": {detail}" if detail else ".")
        )
    return value


def app_bundle_path(*, simulator: bool, configuration: str) -> Path:
    sdk_dir = f"{configuration}-iphonesimulator" if simulator else f"{configuration}-iphoneos"
    return DERIVED_DATA / "Build" / "Products" / sdk_dir / f"{SCHEME}.app"


def build_xcode_cmd(
    *,
    simulator: bool,
    configuration: str,
    team_id: str | None,
    bundle_id: str | None,
    build_number: str,
    device_udid: str | None = None,
) -> list[str]:
    cmd = [
        "xcodebuild",
        "-project",
        str(PROJECT_PATH),
        "-scheme",
        SCHEME,
        "-configuration",
        configuration,
        "-derivedDataPath",
        str(DERIVED_DATA),
        f"CURRENT_PROJECT_VERSION={build_number}",
    ]
    if simulator:
        cmd.extend(
            [
                "-sdk",
                "iphonesimulator",
                "-destination",
                "generic/platform=iOS Simulator",
                "CODE_SIGNING_ALLOWED=NO",
            ]
        )
    else:
        destination = f"platform=iOS,id={device_udid}" if device_udid else "generic/platform=iOS"
        cmd.extend(
            [
                "-sdk",
                "iphoneos",
                "-destination",
                destination,
                "-destination-timeout",
                "300",
                "-allowProvisioningUpdates",
            ]
        )
        if team_id:
            cmd.append(f"DEVELOPMENT_TEAM={team_id}")
        if bundle_id:
            cmd.append(f"PRODUCT_BUNDLE_IDENTIFIER={bundle_id}")
    cmd.append("build")
    return cmd


def normalize_pairing_url(raw: str | None) -> str | None:
    if raw is None:
        return None
    value = raw.strip()
    if not value:
        return None
    if len(value) > 4096 or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in value):
        raise BuildError("The pairing link is too long or contains whitespace/control characters.")
    if value[: len(PAIRING_SCHEME_PREFIX)].lower() != PAIRING_SCHEME_PREFIX:
        raise BuildError("The launch bootstrap value is not a WebLatexMCP pairing link.")
    return PAIRING_SCHEME_PREFIX + value[len(PAIRING_SCHEME_PREFIX) :]


def extract_pairing_url(output: str) -> str:
    """Extract the plain link printed after the terminal QR, without printing it."""
    clean = ANSI_RE.sub("", output)
    normalized_matches: list[str] = []
    for raw in PAIRING_URL_RE.findall(clean):
        stripped = raw.rstrip(_TRAILING_URL_PUNCT)
        normalized = normalize_pairing_url(stripped)
        if normalized is not None:
            normalized_matches.append(normalized)
    unique = list(dict.fromkeys(normalized_matches))
    if len(unique) != 1:
        raise BuildError(
            "`daemon pair` did not return exactly one pairing link. "
            "Run `npm run dev -- daemon pair` and paste the link manually."
        )
    return unique[0]


def normalize_workspace(workspace: str | None) -> str:
    """Match resolveWorkspace's sentinel, home expansion, and lexical path rules."""
    raw = workspace if workspace is not None else os.environ.get("WEB_LATEX_MCP_WORKSPACE")
    selected = (raw or "").strip()
    if not selected:
        raise BuildError(
            "Automatic pairing requires an explicit workspace. Pass WORKSPACE=/absolute/workspace "
            "or set WEB_LATEX_MCP_WORKSPACE; this prevents pairing against the default daemon."
        )
    if selected.lower() == "cwd":
        raise BuildError(
            "WEB_LATEX_MCP_WORKSPACE=cwd is retired and refused by the CLI; pass an explicit "
            "workspace folder instead of administering a different daemon."
        )
    if selected == "~":
        selected = str(Path.home())
    elif selected.startswith("~/"):
        selected = str(Path.home()) + selected[1:]
    selected_path = Path(selected)
    if not selected_path.is_absolute():
        selected_path = REPO_ROOT / selected_path
    # Match the CLI's lexical path resolution: do not resolve symlinks and accidentally
    # administer a different workspace spelling (notably /tmp -> /private/tmp on macOS).
    return os.path.abspath(selected_path)


def request_pairing_url(workspace: str | None) -> str:
    selected_path = normalize_workspace(workspace)
    env = os.environ.copy()
    env["WEB_LATEX_MCP_WORKSPACE"] = selected_path
    npm = shutil.which("npm")
    if not npm:
        raise BuildError("npm is required for automatic pairing but was not found on PATH.")
    proc = _run(
        [npm, "run", "dev", "--", "daemon", "pair"],
        env=env,
        cwd=REPO_ROOT,
    )
    if proc.returncode != 0:
        detail = redact(_detail(proc))[:2000]
        raise BuildError(f"Could not create a daemon pairing link: {detail}")
    return extract_pairing_url((proc.stdout or "") + "\n" + (proc.stderr or ""))


def resolve_pairing_url(args: argparse.Namespace) -> str | None:
    from_env = normalize_pairing_url(os.environ.get(PAIRING_URL_ENV))
    if getattr(args, "pair", False) and from_env:
        raise BuildError(f"Use either --pair or {PAIRING_URL_ENV}, not both.")
    if getattr(args, "pair", False):
        return request_pairing_url(getattr(args, "workspace", None))
    return from_env


def launch_on_device(
    device: DeviceInfo,
    bundle_id: str,
    *,
    pairing_url: str | None = None,
) -> None:
    normalized = normalize_pairing_url(pairing_url)
    cmd = [
        "xcrun",
        "devicectl",
        "device",
        "process",
        "launch",
        "--timeout",
        str(DEVICECTL_LAUNCH_TIMEOUT_SECONDS),
        "--device",
        device.target_id,
    ]
    if normalized:
        # Force a cold launch so the app reads DEVICECTL_CHILD_WEB_LATEX_MCP_PAIRING_URL.
        cmd.append("--terminate-existing")
    cmd.append(bundle_id)
    # devicectl strips DEVICECTL_CHILD_ and forwards the value to the app. The
    # short-lived pairing link therefore stays out of argv and process listings.
    proc = _run(
        cmd,
        pairing_handoff=normalized,
        timeout=DEVICECTL_LAUNCH_TIMEOUT_SECONDS + 15,
    )
    if proc.returncode != 0:
        detail = redact(_detail(proc), [normalized])[:2000]
        raise BuildError(f"Could not launch {bundle_id} on {device.name}: {detail}")


def find_tailscale_bin() -> str | None:
    for candidate in TAILSCALE_CANDIDATES:
        if os.path.isabs(candidate):
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return candidate
        else:
            found = shutil.which(candidate)
            if found:
                return found
    return None


def cmd_doctor(_args: argparse.Namespace) -> int:
    print("WebLatexMCP iOS build environment check")
    print("=" * 38)
    ok = True
    xcode = _run(["xcodebuild", "-version"])
    if xcode.returncode == 0:
        print(f"[ok]   Xcode: {' '.join((xcode.stdout or '').splitlines())}")
    else:
        print(f"[fail] Xcode: {_detail(xcode)}")
        ok = False
    try:
        print(f"[ok]   Apple signing team: {resolve_team_id()}")
    except BuildError as exc:
        print(f"[fail] Apple signing: {exc}")
        ok = False
    if LOCAL_XCCONFIG.is_file():
        print(f"[ok]   Local config: {LOCAL_XCCONFIG} (gitignored)")
    else:
        print("[info] Local config is absent; install/init will generate it when possible.")
    try:
        devices = list_devices()
        physical = [device for device in devices if device.is_physical_ios]
        if physical:
            for device in physical:
                print(
                    f"[info] iPhone: {device.name} ({device.model}) "
                    f"pairing={device.pairing_state or 'unknown'} tunnel={device.tunnel_state or 'unknown'}"
                )
        else:
            print("[warn] No physical iPhone found via devicectl.")
    except BuildError as exc:
        print(f"[warn] {exc}")
    tailscale = find_tailscale_bin()
    if tailscale:
        status = _run([tailscale, "status", "--json"])
        if status.returncode == 0:
            try:
                backend_state = json.loads(status.stdout or "{}").get("BackendState")
            except json.JSONDecodeError:
                backend_state = None
            state_label = str(backend_state) if backend_state else "unknown"
            level = "ok" if state_label == "Running" else "warn"
            prefix = "[ok]  " if level == "ok" else "[warn]"
            print(f"{prefix} Tailscale: {tailscale} (state={state_label})")
        else:
            print(f"[warn] Tailscale CLI: {tailscale} (status exit {status.returncode})")
    else:
        print("[warn] Tailscale CLI not found; the direct-MCP listener still needs it.")
    return 0 if ok else 1


def cmd_init_config(args: argparse.Namespace) -> int:
    existed = LOCAL_XCCONFIG.is_file()
    path = ensure_local_xcconfig(team_id=args.team, bundle_id=args.bundle_id, force=args.force)
    cfg = read_xcconfig(path)
    print(f"{'Keeping' if existed and not args.force else 'Wrote'} {path}")
    print(f"  DEVELOPMENT_TEAM = {cfg.get('DEVELOPMENT_TEAM', '')}")
    if cfg.get("PRODUCT_BUNDLE_IDENTIFIER"):
        print(f"  PRODUCT_BUNDLE_IDENTIFIER = {cfg['PRODUCT_BUNDLE_IDENTIFIER']}")
    if existed and not args.force and (args.team or args.bundle_id):
        print("  Existing file left unchanged; use --force to regenerate it.")
    return 0


def _require_xcode_udid(device: DeviceInfo) -> str:
    if not device.udid:
        raise BuildError(
            f"Device {device.name!r} is missing a hardware UDID required for xcodebuild "
            "-destination id=...; reconnect and unlock it, then re-run `make -C ios doctor`."
        )
    return device.udid


def _device_build_args(args: argparse.Namespace) -> tuple[str, str, str, DeviceInfo]:
    configuration = "Release" if args.release else "Debug"
    if not args.team and not args.bundle_id:
        ensure_local_xcconfig()
    team_id = resolve_team_id(args.team)
    bundle_id = resolve_bundle_id(args.bundle_id)
    device = select_device(list_devices(), args.device)
    return configuration, team_id, bundle_id, device


def _run_xcodebuild(
    *,
    simulator: bool,
    configuration: str,
    team_id: str | None,
    bundle_id: str | None,
    build_number: str,
    device: DeviceInfo | None = None,
) -> Path:
    if simulator:
        device_udid = None
        target = "simulator"
    else:
        if device is None:
            raise BuildError("A target device is required for device builds.")
        device_udid = _require_xcode_udid(device)
        target = device.name
    cmd = build_xcode_cmd(
        simulator=simulator,
        configuration=configuration,
        team_id=team_id,
        bundle_id=bundle_id,
        build_number=build_number,
        device_udid=device_udid,
    )
    print(f"Building {SCHEME} ({configuration}, build {build_number}, {target})...")
    proc = _run(cmd, capture=False, timeout=XCODEBUILD_TIMEOUT_SECONDS)
    if proc.returncode != 0:
        raise BuildError(f"xcodebuild failed with exit status {proc.returncode}.")
    return app_bundle_path(simulator=simulator, configuration=configuration)


def cmd_build(args: argparse.Namespace) -> int:
    configuration = "Release" if args.release else "Debug"
    build_number = compute_build_number()
    if args.simulator:
        app = _run_xcodebuild(
            simulator=True,
            configuration=configuration,
            team_id=None,
            bundle_id=None,
            build_number=build_number,
        )
    else:
        configuration, team_id, bundle_id, device = _device_build_args(args)
        app = _run_xcodebuild(
            simulator=False,
            configuration=configuration,
            team_id=team_id,
            bundle_id=bundle_id,
            build_number=build_number,
            device=device,
        )
    print(f"Built: {app}")
    return 0


def cmd_install(args: argparse.Namespace) -> int:
    if os.environ.get("XCODE_XCCONFIG_FILE"):
        raise BuildError(XCODE_XCCONFIG_ERROR)
    env_pairing_url = normalize_pairing_url(os.environ.get(PAIRING_URL_ENV))
    if args.no_launch:
        if args.pair:
            raise BuildError("--pair needs a launch; remove --no-launch or omit --pair.")
        if env_pairing_url:
            raise BuildError(
                f"{PAIRING_URL_ENV} needs a launch; remove --no-launch or unset {PAIRING_URL_ENV}."
            )
    if args.pair and env_pairing_url:
        raise BuildError(f"Use either --pair or {PAIRING_URL_ENV}, not both.")
    selected_workspace: str | None = None
    if args.pair:
        selected_workspace = normalize_workspace(args.workspace)
    build_number = compute_build_number()
    configuration, team_id, bundle_id, device = _device_build_args(args)
    print(f"Target device: {device.name} ({device.model})")
    app = _run_xcodebuild(
        simulator=False,
        configuration=configuration,
        team_id=team_id,
        bundle_id=bundle_id,
        build_number=build_number,
        device=device,
    )
    if not app.is_dir():
        raise BuildError(f"Expected app bundle not found at {app}")
    print(f"Installing {app.name} onto {device.name}...")
    install_proc = _run(
        [
            "xcrun",
            "devicectl",
            "device",
            "install",
            "app",
            "--timeout",
            str(DEVICECTL_INSTALL_TIMEOUT_SECONDS),
            "--device",
            device.target_id,
            str(app),
        ],
        capture=False,
        timeout=DEVICECTL_INSTALL_TIMEOUT_SECONDS + 15,
    )
    if install_proc.returncode != 0:
        raise BuildError(
            "Install failed. Keep the iPhone unlocked and trusted; check devicectl and provisioning."
        )
    if not args.no_launch:
        # Request a short-lived code only after the potentially long build/install.
        pairing_url = request_pairing_url(selected_workspace) if args.pair else env_pairing_url
        if pairing_url:
            print("Launching with a pairing confirmation; review the computer name on the phone.")
        else:
            print(f"Launching {bundle_id}...")
        launch_on_device(device, bundle_id, pairing_url=pairing_url)
    print("Done.")
    return 0


def cmd_configure(args: argparse.Namespace) -> int:
    bundle_id = resolve_bundle_id(args.bundle_id)
    device = select_device(list_devices(), args.device)
    pairing_url = resolve_pairing_url(args)
    if not pairing_url:
        raise BuildError(
            "No pairing link supplied. Use PAIR=1 WORKSPACE=/absolute/workspace or set "
            f"{PAIRING_URL_ENV}."
        )
    print("Launching with a pairing confirmation; review the computer name on the phone.")
    launch_on_device(device, bundle_id, pairing_url=pairing_url)
    print("Done.")
    return 0


def cmd_test(_args: argparse.Namespace) -> int:
    """Run helper tests and plist lint with the same scrubbed child environment."""
    commands = [
        [sys.executable, "-m", "unittest", "discover", "-s", "scripts/tests", "-v"],
        ["plutil", "-lint", str(PROJECT_PATH / "project.pbxproj")],
        ["plutil", "-lint", str(IOS_DIR / "Info.plist")],
    ]
    for command in commands:
        proc = _run(command, capture=False, cwd=IOS_DIR, timeout=XCODEBUILD_TIMEOUT_SECONDS)
        if proc.returncode != 0:
            raise BuildError(f"Test command failed with exit status {proc.returncode}: {command[0]}")
    return 0


def cmd_test_sim(args: argparse.Namespace) -> int:
    command = [
        "xcodebuild",
        "test",
        "-project",
        str(PROJECT_PATH),
        "-scheme",
        SCHEME,
        "-derivedDataPath",
        str(DERIVED_DATA),
        "-destination",
        f"platform=iOS Simulator,name={args.simulator}",
    ]
    proc = _run(command, capture=False, cwd=IOS_DIR, timeout=XCODEBUILD_TIMEOUT_SECONDS)
    if proc.returncode != 0:
        raise BuildError(f"Simulator tests failed with exit status {proc.returncode}.")
    return 0


class SafeArgumentParser(argparse.ArgumentParser):
    """Argument parser that never echoes a credential in an error message."""

    def error(self, message: str) -> None:
        self.exit(2, f"{self.prog}: error: {redact(message)}\n")


def build_parser() -> argparse.ArgumentParser:
    parser = SafeArgumentParser(description="Build, install, and configure WebLatexMCP for iOS.")
    sub = parser.add_subparsers(dest="command", required=True)

    doctor = sub.add_parser("doctor", help="Check Xcode, signing, devices, and Tailscale.")
    doctor.set_defaults(func=cmd_doctor)

    init = sub.add_parser("init-config", help="Generate gitignored Config/Local.xcconfig.")
    init.add_argument("--team", help="Apple Developer Team ID (10 letters/digits).")
    init.add_argument("--bundle-id", help=f"Bundle ID override (default: {DEFAULT_BUNDLE_ID}).")
    init.add_argument("--force", action="store_true", help="Overwrite an existing Local.xcconfig.")
    init.set_defaults(func=cmd_init_config)

    build = sub.add_parser("build", help="Build for a paired iPhone or the simulator.")
    build.add_argument("--device", help="Device name, model, or UDID.")
    build.add_argument("--simulator", action="store_true", help="Build unsigned for iOS Simulator.")
    build.add_argument("--release", action="store_true", help="Use Release instead of Debug.")
    build.add_argument("--team", help="Apple Developer Team ID override.")
    build.add_argument("--bundle-id", help="Bundle ID override.")
    build.set_defaults(func=cmd_build)

    install = sub.add_parser("install", help="Build, install, and launch on a paired iPhone.")
    install.add_argument("--device", help="Device name, model, or UDID.")
    install.add_argument("--release", action="store_true", help="Use Release instead of Debug.")
    install.add_argument("--team", help="Apple Developer Team ID override.")
    install.add_argument("--bundle-id", help="Bundle ID override.")
    install.add_argument("--pair", action="store_true", help="Request a fresh link from the selected daemon.")
    install.add_argument("--workspace", help="Explicit WEB_LATEX_MCP_WORKSPACE for --pair.")
    install.add_argument("--no-launch", action="store_true", help="Install without launching the app.")
    install.set_defaults(func=cmd_install)

    configure = sub.add_parser("configure", help="Relaunch the installed app with a pairing link.")
    configure.add_argument("--device", help="Device name, model, or UDID.")
    configure.add_argument("--bundle-id", help="Bundle ID override.")
    configure.add_argument("--pair", action="store_true", help="Request a fresh link from the selected daemon.")
    configure.add_argument("--workspace", help="Explicit WEB_LATEX_MCP_WORKSPACE for --pair.")
    configure.set_defaults(func=cmd_configure)

    test = sub.add_parser("test", help="Run helper tests and plist lint with scrubbed children.")
    test.set_defaults(func=cmd_test)
    test_sim = sub.add_parser("test-sim", help="Run Swift tests with the guarded xcodebuild runner.")
    test_sim.add_argument("--simulator", default="iPhone 17", help="Simulator name (default: iPhone 17).")
    test_sim.set_defaults(func=cmd_test_sim)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except BuildError as exc:
        env_secret = (os.environ.get(PAIRING_URL_ENV) or "").strip() or None
        print(f"error: {redact(str(exc), [env_secret])}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
