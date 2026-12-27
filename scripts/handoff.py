#!/usr/bin/env python3
"""AI Swarm Handoff — mirror Agent A cloud agents to portable AGENTS.md files.

Security model:
- API keys are read at runtime from env vars or the local OpenCode config.
- Keys are NEVER written to AGENTS.md / .agent-handoff.json / opencode.json / stdout.
- Generated OpenCode configs reference env vars as {env:VAR_NAME}.
- Only user-scoped Agent A endpoints are used (no admin key required).

Stdlib only (Python 3.8+).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCHEMA = "ai-swarm-handoff/v1"
AGENTS_FILE = "AGENTS.md"
MANIFEST_FILE = ".agent-handoff.json"
BACKUP_ROOT = ".agent-handoff"
BACKUP_DIR = ".agent-handoff/backups"
BEGIN_MARKER = "<!-- ai-swarm-handoff:begin -->"
END_MARKER = "<!-- ai-swarm-handoff:end -->"
DEFAULT_AGENTA_BASE = "https://api.agenta.chat"
USER_AGENT = "ai-swarm-handoff/1.0"

# Cloud provider -> direct local provider hint. No secrets here — env var *names* only.
PROVIDER_HINTS: Dict[str, Dict[str, str]] = {
    "opencode": {
        "provider_id": "opencode-go",
        "label": "OpenCode Go",
        "package": "@opencode/ai/providers/openai-compatible",
        "base_url": "https://opencode.ai/inference/go/openai/v1",
        "api_key_env": "OPENCODE_API_KEY",
    },
    "openrouter": {
        "provider_id": "openrouter",
        "label": "OpenRouter",
        "package": "@opencode/ai/providers/openai-compatible",
        "base_url": "https://openrouter.ai/api/v1",
        "api_key_env": "OPENROUTER_API_KEY",
    },
    "openai": {
        "provider_id": "openai",
        "label": "OpenAI",
        "package": "@opencode/ai/providers/openai-compatible",
        "base_url": "https://api.openai.com/v1",
        "api_key_env": "OPENAI_API_KEY",
    },
    "groq": {
        "provider_id": "groq",
        "label": "Groq",
        "package": "@opencode/ai/providers/openai-compatible",
        "base_url": "https://api.groq.com/openai/v1",
        "api_key_env": "GROQ_API_KEY",
    },
    "grok": {
        "provider_id": "xai",
        "label": "xAI",
        "package": "@opencode/ai/providers/openai-compatible",
        "base_url": "https://api.x.ai/v1",
        "api_key_env": "XAI_API_KEY",
    },
    "mistral": {
        "provider_id": "mistral",
        "label": "Mistral",
        "package": "@opencode/ai/providers/openai-compatible",
        "base_url": "https://api.mistral.ai/v1",
        "api_key_env": "MISTRAL_API_KEY",
    },
    "glm": {
        "provider_id": "zai",
        "label": "Z.ai",
        "package": "@opencode/ai/providers/openai-compatible",
        "base_url": "https://api.z.ai/api/paas/v4",
        "api_key_env": "ZAI_API_KEY",
    },
    "sealion": {
        "provider_id": "sealion",
        "label": "Sea Lion",
        "package": "@opencode/ai/providers/openai-compatible",
        "base_url": "https://api.sea-lion.ai/v1",
        "api_key_env": "SEALION_API_KEY",
    },
}

AGENT_A_FALLBACK_PACKAGE = "@opencode/ai/providers/openai-compatible/responses"


class HandoffError(Exception):
    """User-facing error (never includes secrets)."""


# ---------------------------------------------------------------------------
# Small utilities
# ---------------------------------------------------------------------------

def iso_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def normalize_base_url(raw: Optional[str]) -> str:
    base = (raw or DEFAULT_AGENTA_BASE).strip().rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    if not re.match(r"^https?://", base):
        raise HandoffError(f"Invalid Agent A base URL: {base!r} (expected http:// or https://)")
    return base


def strip_jsonc(text: str) -> str:
    """Strip // and /* */ comments + trailing commas (strings preserved)."""
    out: List[str] = []
    i, n = 0, len(text)
    in_str = False
    esc = False
    while i < n:
        c = text[i]
        if in_str:
            out.append(c)
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
            i += 1
            continue
        if c == '"':
            in_str = True
            out.append(c)
            i += 1
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] not in "\r\n":
                i += 1
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i += 2
            continue
        out.append(c)
        i += 1
    cleaned = "".join(out)
    return re.sub(r",\s*([}\]])", r"\1", cleaned)


def parse_json_text(text: str, label: str = "JSON") -> Any:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        try:
            return json.loads(strip_jsonc(text))
        except json.JSONDecodeError as exc:
            raise HandoffError(f"Could not parse {label}: {exc}") from exc


def load_json_file(path: Path) -> Any:
    try:
        return parse_json_text(path.read_text(encoding="utf-8"), str(path))
    except OSError as exc:
        raise HandoffError(f"Could not read {path}: {exc}") from exc


def write_json_file(path: Path, data: Any) -> None:
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def backup_file(directory: Path, file_path: Path) -> Path:
    root = directory / BACKUP_ROOT
    bdir = directory / BACKUP_DIR
    bdir.mkdir(parents=True, exist_ok=True)
    # Keep backup dirs from being committed accidentally.
    gi = root / ".gitignore"
    if not gi.exists():
        gi.write_text("backups/\n", encoding="utf-8")
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    dest = bdir / f"{file_path.name}.{ts}"
    n = 1
    while dest.exists():
        dest = bdir / f"{file_path.name}.{ts}.{n}"
        n += 1
    shutil.copy2(file_path, dest)
    return dest


def resolve_env_placeholder(value: str) -> str:
    m = re.fullmatch(r"\s*\{env:([A-Za-z_][A-Za-z0-9_]*)\}\s*", str(value or ""))
    if m:
        return os.environ.get(m.group(1), "").strip()
    return str(value or "").strip()


# ---------------------------------------------------------------------------
# Auth + HTTP (user key only; never log key)
# ---------------------------------------------------------------------------

def find_agent_key() -> str:
    env_key = (os.environ.get("AGENTA_API_KEY") or "").strip()
    if env_key:
        return env_key
    home = Path.home()
    for cfg_path in (
        home / ".config/opencode/opencode.json",
        home / ".config/opencode/opencode.jsonc",
    ):
        if not cfg_path.exists():
            continue
        try:
            cfg = load_json_file(cfg_path)
        except HandoffError:
            continue
        for root_key in ("providers", "provider"):
            container = cfg.get(root_key) if isinstance(cfg, dict) else None
            if not isinstance(container, dict):
                continue
            agent_a = container.get("agent-a")
            if not isinstance(agent_a, dict):
                continue
            for field in ("settings", "options"):
                settings = agent_a.get(field)
                if isinstance(settings, dict) and settings.get("apiKey"):
                    key = resolve_env_placeholder(str(settings["apiKey"]))
                    if key:
                        return key
    raise HandoffError(
        "No Agent A API key found. Export AGENTA_API_KEY or configure "
        "providers.agent-a.settings.apiKey in ~/.config/opencode/opencode.json."
    )


def api_request(
    method: str,
    base_url: str,
    path: str,
    key: str,
    payload: Optional[Dict[str, Any]] = None,
    timeout: int = 90,
) -> Tuple[int, str]:
    url = base_url.rstrip("/") + path
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        "X-API-Key": key,
        "Authorization": "Bearer " + key,
    }
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        raise HandoffError(f"{method} {path} failed: HTTP {exc.code} — {body[:400]}") from exc
    except urllib.error.URLError as exc:
        raise HandoffError(f"{method} {path} failed: {exc.reason}") from exc


def fetch_agent_config(base_url: str, key: str, slug: str) -> Dict[str, Any]:
    path = "/v1/agents/config?slug=" + urllib.parse.quote(slug, safe="")
    _, body = api_request("GET", base_url, path, key)
    cfg = parse_json_text(body, "agent config response")
    if not isinstance(cfg, dict) or not cfg.get("slug"):
        raise HandoffError("Unexpected agent config response from Agent A")
    return cfg


# ---------------------------------------------------------------------------
# AGENTS.md managed block
# ---------------------------------------------------------------------------

_MARKERS_RE = re.compile(
    re.escape(BEGIN_MARKER) + r"\n?(.*?)\n?" + re.escape(END_MARKER),
    re.DOTALL,
)


def render_managed_block(system_message: str) -> str:
    body = (system_message or "").strip("\n")
    return f"{BEGIN_MARKER}\n{body}\n{END_MARKER}\n"


def extract_system_message(agents_text: str) -> Tuple[str, bool]:
    """Return (system_message, was_managed_block)."""
    m = _MARKERS_RE.search(agents_text)
    if m:
        return m.group(1).strip("\n"), True
    return agents_text.strip("\n"), False


def write_agents_file(directory: Path, system_message: str, replace: bool = False) -> Path:
    path = directory / AGENTS_FILE
    block = render_managed_block(system_message)
    if path.exists():
        old = path.read_text(encoding="utf-8")
        if _MARKERS_RE.search(old):
            new = _MARKERS_RE.sub(lambda _m: block.rstrip("\n"), old, count=1)
            if not new.endswith("\n"):
                new += "\n"
        elif replace:
            new = block
        else:
            # Preserve existing content, append the managed handoff block.
            base = old if old.endswith("\n") else old + "\n"
            new = base + ("\n" if base.strip() else "") + block
        if new != old:
            backup_file(directory, path)
            path.write_text(new, encoding="utf-8")
    else:
        path.write_text(block, encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# Manifest + OpenCode config
# ---------------------------------------------------------------------------

def build_manifest(cfg: Dict[str, Any], base_url: str) -> Dict[str, Any]:
    slug = cfg["slug"]
    provider = str(cfg.get("provider") or "")
    model = str(cfg.get("model") or "")
    hint = PROVIDER_HINTS.get(provider)
    direct: Optional[Dict[str, Any]] = None
    if hint and model:
        direct = {
            "provider_id": hint["provider_id"],
            "label": hint["label"],
            "model": model,
            "ref": f"{hint['provider_id']}/{model}",
            "base_url": hint["base_url"],
            "api_key_env": hint["api_key_env"],
            "package": hint["package"],
        }
    fallback = {
        "provider_id": "agent-a",
        "label": "Agent A (cloud)",
        "model": slug,
        "ref": f"agent-a/{slug}",
        "base_url": base_url.rstrip("/") + "/v1",
        "api_key_env": "AGENTA_API_KEY",
        "package": AGENT_A_FALLBACK_PACKAGE,
    }
    return {
        "schema": SCHEMA,
        "agent": {
            "slug": slug,
            "name": cfg.get("name", slug),
            "description": cfg.get("description", ""),
            "provider": provider,
            "model": model,
            "temp": cfg.get("temp"),
        },
        "cloud": {
            "base_url": base_url,
            "config_path": "/v1/agents/config",
            "sync_path": "/admin/personality/fork",
            "key_env": "AGENTA_API_KEY",
            "pulled_at": iso_now(),
            "system_message_sha256": sha256_text(str(cfg.get("system_message") or "")),
        },
        "direct": direct,
        "fallback": fallback,
        "opencode": {
            "direct_model": direct["ref"] if direct else None,
            "cloud_model": fallback["ref"],
        },
    }


def configure_opencode(directory: Path, manifest: Dict[str, Any], model_mode: str = "direct") -> Tuple[Path, str]:
    direct = manifest.get("direct")
    fallback = manifest.get("fallback") or {}
    if model_mode == "cloud" or not direct:
        selected = fallback
        selected_mode = "cloud"
    else:
        selected = direct
        selected_mode = "direct"
    if not selected or not selected.get("ref"):
        raise HandoffError("Manifest has no model reference for OpenCode")

    path = directory / "opencode.json"
    if not path.exists():
        alt = directory / "opencode.jsonc"
        if alt.exists():
            path = alt
    original_text: Optional[str] = None
    if path.exists():
        original_text = path.read_text(encoding="utf-8")
        cfg = parse_json_text(original_text, str(path))
        if not isinstance(cfg, dict):
            raise HandoffError(f"{path} must contain a JSON object")
    else:
        cfg = {"$schema": "https://opencode.ai/config.json"}

    providers = cfg.setdefault("providers", {})
    if not isinstance(providers, dict):
        raise HandoffError(f"{path}: 'providers' must be an object")

    entries: List[Dict[str, Any]] = []
    if direct:
        entries.append(direct)
    if fallback:
        entries.append(fallback)

    for item in entries:
        pid = item["provider_id"]
        entry = providers.get(pid)
        if not isinstance(entry, dict):
            entry = providers[pid] = {}
        entry.setdefault("name", item.get("label", pid))
        entry.setdefault("package", item.get("package", "@opencode/ai/providers/openai-compatible"))
        settings = entry.setdefault("settings", {})
        if isinstance(settings, dict):
            settings.setdefault("baseURL", item.get("base_url"))
            settings.setdefault("apiKey", "{env:" + str(item.get("api_key_env", "API_KEY")) + "}")
        models = entry.setdefault("models", {})
        if isinstance(models, dict):
            models.setdefault(item["model"], {"name": item["model"]})

    cfg["model"] = selected["ref"]
    new_text = json.dumps(cfg, indent=2, ensure_ascii=False) + "\n"
    if original_text is not None and new_text != original_text:
        backup_file(directory, path)
    if new_text != original_text:
        path.write_text(new_text, encoding="utf-8")
    summary = f"{selected['ref']} ({selected_mode} mode)"
    return path, summary


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

def resolve_base_url(arg_base: Optional[str] = None, manifest: Optional[Dict[str, Any]] = None) -> str:
    if arg_base:
        return normalize_base_url(arg_base)
    env_base = (os.environ.get("AGENTA_BASE_URL") or "").strip()
    if env_base:
        return normalize_base_url(env_base)
    if manifest:
        stored = ((manifest.get("cloud") or {}).get("base_url") or "").strip()
        if stored:
            return normalize_base_url(stored)
    return normalize_base_url(None)


def export_agent(
    slug: str,
    directory: Path,
    base_url: Optional[str] = None,
    opencode: bool = False,
    model_mode: str = "direct",
    replace: bool = False,
) -> Dict[str, Any]:
    directory = directory.expanduser().resolve()
    directory.mkdir(parents=True, exist_ok=True)
    base = resolve_base_url(base_url)
    key = find_agent_key()
    cfg = fetch_agent_config(base, key, slug)
    system_message = str(cfg.get("system_message") or "")
    agents_path = write_agents_file(directory, system_message, replace=replace)
    manifest = build_manifest(cfg, base)
    manifest_path = directory / MANIFEST_FILE
    write_json_file(manifest_path, manifest)

    opencode_path: Optional[Path] = None
    opencode_summary: Optional[str] = None
    if opencode:
        opencode_path, opencode_summary = configure_opencode(directory, manifest, model_mode=model_mode)

    return {
        "slug": slug,
        "agents_path": str(agents_path),
        "manifest_path": str(manifest_path),
        "system_message_chars": len(system_message),
        "system_message_sha256": sha256_text(system_message),
        "manifest": manifest,
        "opencode_path": str(opencode_path) if opencode_path else None,
        "opencode_summary": opencode_summary,
    }


def parse_overrides(args: argparse.Namespace, manifest: Dict[str, Any]) -> Dict[str, Any]:
    overrides: Dict[str, Any] = {}
    if getattr(args, "all_meta", False):
        agent = manifest.get("agent") or {}
        for field in ("model", "provider", "temp", "description"):
            if agent.get(field) is not None:
                overrides[field] = agent[field]
    if getattr(args, "model", None) is not None:
        overrides["model"] = args.model
    if getattr(args, "provider", None) is not None:
        overrides["provider"] = args.provider
    if getattr(args, "temp", None) is not None:
        overrides["temp"] = float(args.temp)
    if getattr(args, "description", None) is not None:
        overrides["description"] = args.description
    return overrides


def push_agent(
    directory: Path,
    slug: Optional[str] = None,
    base_url: Optional[str] = None,
    dry_run: bool = False,
    refresh: bool = True,
    test: bool = True,
    allow_empty: bool = False,
    overrides: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    directory = directory.expanduser().resolve()
    agents_path = directory / AGENTS_FILE
    if not agents_path.exists():
        raise HandoffError(f"{agents_path} not found — run export first or create AGENTS.md")
    manifest_path = directory / MANIFEST_FILE
    manifest: Dict[str, Any] = {}
    if manifest_path.exists():
        loaded = load_json_file(manifest_path)
        if isinstance(loaded, dict):
            manifest = loaded
    slug = slug or (manifest.get("agent") or {}).get("slug")
    if not slug:
        raise HandoffError("No agent slug in .agent-handoff.json — pass --slug or run export first")

    system_message, managed = extract_system_message(agents_path.read_text(encoding="utf-8"))
    if not system_message.strip() and not allow_empty:
        raise HandoffError("AGENTS.md system message is empty — refusing to push (use --allow-empty to override)")
    overrides = dict(overrides or {})

    base = resolve_base_url(base_url, manifest)
    key = find_agent_key()
    cloud_cfg = fetch_agent_config(base, key, slug)

    cloud_msg = str(cloud_cfg.get("system_message") or "")
    changes: List[str] = []
    if system_message != cloud_msg:
        changes.append(
            f"system_message ({len(cloud_msg)} → {len(system_message)} chars, "
            f"{sha256_text(cloud_msg)[:10]} → {sha256_text(system_message)[:10]})"
        )
    for field, value in overrides.items():
        if cloud_cfg.get(field) != value:
            changes.append(f"{field}: {cloud_cfg.get(field)!r} → {value!r}")

    result: Dict[str, Any] = {
        "slug": slug,
        "managed_block": managed,
        "dry_run": dry_run,
        "changes": changes,
        "base_url": base,
    }
    if dry_run:
        return result

    payload: Dict[str, Any] = {
        "source": slug,
        "target": slug,  # in-place update of the caller's own agent copy
        "system_message": system_message,
    }
    payload.update(overrides)
    _, body = api_request("POST", base, "/admin/personality/fork", key, payload=payload)
    resp = parse_json_text(body, "push response")
    if not isinstance(resp, dict) or not resp.get("ok"):
        raise HandoffError(f"Agent A did not confirm the update: {body[:300]}")

    if refresh:
        api_request("POST", base, "/admin/personality/refresh", key, payload=None)

    updated_cfg = dict(cloud_cfg)
    updated_cfg["system_message"] = system_message
    for field, value in overrides.items():
        updated_cfg[field] = value
    new_manifest = build_manifest(updated_cfg, base)
    new_manifest["cloud"]["pushed_at"] = iso_now()
    write_json_file(manifest_path, new_manifest)
    result["manifest_path"] = str(manifest_path)

    if test:
        try:
            _, test_body = api_request(
                "POST",
                base,
                "/v1/chat/completions",
                key,
                payload={
                    "model": slug,
                    "messages": [{"role": "user", "content": "Reply with exactly: OK"}],
                    "stream": False,
                },
            )
            test_obj = parse_json_text(test_body, "chat test response")
            msg = ""
            if isinstance(test_obj, dict):
                choices = test_obj.get("choices") or []
                if choices and isinstance(choices[0], dict):
                    msg = str(((choices[0].get("message") or {}).get("content")) or "")
            result["test_content"] = msg[:200]
            result["test_ok"] = bool(msg.strip())
        except HandoffError as exc:
            result["test_ok"] = False
            result["test_error"] = str(exc)

    return result


def status_agent(directory: Path, base_url: Optional[str] = None, slug: Optional[str] = None) -> Dict[str, Any]:
    directory = directory.expanduser().resolve()
    manifest_path = directory / MANIFEST_FILE
    manifest: Dict[str, Any] = {}
    if manifest_path.exists():
        loaded = load_json_file(manifest_path)
        if isinstance(loaded, dict):
            manifest = loaded
    slug = slug or (manifest.get("agent") or {}).get("slug")
    if not slug:
        raise HandoffError("No agent slug in .agent-handoff.json — pass --slug or run export first")
    agents_path = directory / AGENTS_FILE
    local_msg = None
    if agents_path.exists():
        local_msg, _ = extract_system_message(agents_path.read_text(encoding="utf-8"))
    base = resolve_base_url(base_url, manifest)
    key = find_agent_key()
    cfg = fetch_agent_config(base, key, slug)
    cloud_msg = str(cfg.get("system_message") or "")
    local_hash = sha256_text(local_msg) if local_msg is not None else None
    cloud_hash = sha256_text(cloud_msg)
    return {
        "slug": slug,
        "provider": cfg.get("provider"),
        "model": cfg.get("model"),
        "temp": cfg.get("temp"),
        "local_present": local_msg is not None,
        "local_chars": len(local_msg) if local_msg is not None else None,
        "cloud_chars": len(cloud_msg),
        "in_sync": local_hash == cloud_hash,
        "local_sha256": local_hash,
        "cloud_sha256": cloud_hash,
        "base_url": base,
    }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="handoff.py",
        description="Mirror Agent A cloud agents ↔ portable AGENTS.md handoffs.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_export = sub.add_parser("export", aliases=["pull", "handoff"], help="Pull an Agent A agent into ./AGENTS.md + .agent-handoff.json")
    p_export.add_argument("slug", help="Agent slug visible in your /v1/models")
    p_export.add_argument("--dir", default=".", help="Target directory (default: current folder)")
    p_export.add_argument("--base-url", default=None, help="Agent A base URL (default: $AGENTA_BASE_URL or https://api.agenta.chat)")
    p_export.add_argument("--opencode", action="store_true", help="Also merge an OpenCode provider/model config into opencode.json")
    p_export.add_argument("--model-mode", choices=["direct", "cloud"], default="direct", help="Which model to select in opencode.json (default: direct)")
    p_export.add_argument("--replace", action="store_true", help="Replace existing AGENTS.md instead of appending the managed block")

    p_push = sub.add_parser("push", aliases=["import", "sync", "save"], help="Push/import local AGENTS.md changes back to the cloud agent (in-place edit)")
    p_push.add_argument("--dir", default=".", help="Handoff directory (default: current folder)")
    p_push.add_argument("--slug", default=None, help="Override agent slug (default: from .agent-handoff.json)")
    p_push.add_argument("--base-url", default=None, help="Agent A base URL")
    p_push.add_argument("--dry-run", action="store_true", help="Show what would change without calling Agent A")
    p_push.add_argument("--no-refresh", action="store_true", help="Skip /admin/personality/refresh")
    p_push.add_argument("--no-test", action="store_true", help="Skip the post-push minimal chat test")
    p_push.add_argument("--allow-empty", action="store_true", help="Allow pushing an empty system message")
    p_push.add_argument("--all-meta", action="store_true", help="Also push model/provider/temp/description from the manifest")
    p_push.add_argument("--model", default=None, help="Override cloud model")
    p_push.add_argument("--provider", default=None, help="Override cloud provider")
    p_push.add_argument("--temp", default=None, help="Override cloud temperature")
    p_push.add_argument("--description", default=None, help="Override cloud agent description")

    p_status = sub.add_parser("status", help="Compare local AGENTS.md with the cloud agent config")
    p_status.add_argument("--dir", default=".", help="Handoff directory")
    p_status.add_argument("--slug", default=None, help="Override agent slug")
    p_status.add_argument("--base-url", default=None, help="Agent A base URL")

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    # Normalize CLI aliases (export/pull/handoff, push/import/sync/save).
    args.command = {
        "pull": "export",
        "handoff": "export",
        "import": "push",
        "sync": "push",
        "save": "push",
    }.get(args.command, args.command)
    try:
        if args.command == "export":
            out = export_agent(
                args.slug,
                Path(args.dir),
                base_url=args.base_url,
                opencode=args.opencode,
                model_mode=args.model_mode,
                replace=args.replace,
            )
            m = out["manifest"]
            direct = m.get("direct")
            print(f"Exported agent '{out['slug']}'")
            print(f"  AGENTS.md: {out['agents_path']} ({out['system_message_chars']} chars, sha256:{out['system_message_sha256'][:12]})")
            print(f"  manifest:  {out['manifest_path']}")
            if direct:
                print(f"  direct:    {direct['ref']}  [{direct['label']}; key env {direct['api_key_env']}]")
            print(f"  cloud:     {m['fallback']['ref']}  [Agent A; key env {m['fallback']['api_key_env']}]")
            if out["opencode_path"]:
                print(f"  opencode:  {out['opencode_path']} → model = {out['opencode_summary']}")
            print("  Push local AGENTS.md edits back with: handoff.py push")
            return 0

        if args.command == "push":
            directory = Path(args.dir)
            manifest_path = directory.expanduser().resolve() / MANIFEST_FILE
            manifest_dummy: Dict[str, Any] = {}
            if manifest_path.exists():
                loaded = load_json_file(manifest_path)
                if isinstance(loaded, dict):
                    manifest_dummy = loaded
            overrides = parse_overrides(args, manifest_dummy)
            out = push_agent(
                directory,
                slug=args.slug,
                base_url=args.base_url,
                dry_run=args.dry_run,
                refresh=not args.no_refresh,
                test=not args.no_test,
                allow_empty=args.allow_empty,
                overrides=overrides,
            )
            if out["dry_run"]:
                print(f"Dry run for agent '{out['slug']}' ({out['base_url']})")
                if out["changes"]:
                    for c in out["changes"]:
                        print("  would update:", c)
                else:
                    print("  no differences — nothing to push")
                print("  (no changes sent; drop --dry-run to push)")
                return 0
            print(f"Pushed handoff to cloud agent '{out['slug']}'")
            if out["changes"]:
                for c in out["changes"]:
                    print("  updated:", c)
            else:
                print("  no prompt/metadata differences (cloud re-saved)")
            if not args.no_refresh:
                print("  refreshed personality cache")
            if "test_ok" in out:
                if out["test_ok"]:
                    print(f"  test: OK → {out.get('test_content', '')!r}")
                else:
                    print(f"  test: WARNING → {out.get('test_error') or 'empty reply'}")
            print(f"  manifest updated: {out.get('manifest_path')}")
            return 0

        if args.command == "status":
            out = status_agent(Path(args.dir), base_url=args.base_url, slug=args.slug)
            print(f"agent:  {out['slug']}")
            print(f"cloud:  provider={out['provider']} model={out['model']} temp={out['temp']} ({out['cloud_chars']} chars, sha256:{out['cloud_sha256'][:12]})")
            if out["local_present"]:
                print(f"local:  AGENTS.md ({out['local_chars']} chars, sha256:{(out['local_sha256'] or '')[:12]})")
                print("state:  in sync" if out["in_sync"] else "state:  local differs from cloud — run push to update the agent")
            else:
                print("local:  AGENTS.md missing")
            return 0
        return 2
    except HandoffError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Interrupted", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
