#!/usr/bin/env python3
"""Build chrono-tracker Docker image locally and deploy to the GCP VM via IAP SSH."""

import argparse
import gzip
import os
import shlex
import subprocess
import sys
import tarfile
from io import BytesIO
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
IMAGE_TAG = "chrono-tracker:latest"
COMPOSE_PROD_FILE = REPO_ROOT / "docker-compose.prod.yml"


def load_env_file(env_path: Path) -> None:
    """Zero-dependency .env loader (preserves existing environment variables)."""
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        os.environ.setdefault(key, value)


def run(cmd: list[str], *, input_bytes: bytes | None = None, cwd: Path | None = None) -> None:
    print(f"+ {' '.join(shlex.quote(c) for c in cmd)}")
    subprocess.run(cmd, check=True, input=input_bytes, cwd=cwd)


def is_truthy(val: str) -> bool:
    return val.strip().lower() in {"1", "true", "yes"}


def normalize_team_domain(raw: str) -> str:
    domain = raw.strip()
    for prefix in ("https://", "http://"):
        if domain.lower().startswith(prefix):
            domain = domain[len(prefix) :]
    domain = domain.rstrip("/")
    if domain and "." not in domain:
        domain = f"{domain}.cloudflareaccess.com"
    return domain.lower()


def export_compressed_image(image_tag: str) -> bytes:
    print(f"+ docker save {shlex.quote(image_tag)} | gzip")
    proc = subprocess.run(
        ["docker", "save", image_tag],
        check=True,
        capture_output=True,
    )
    return gzip.compress(proc.stdout, compresslevel=6)


def add_bytes_to_tar(tf: tarfile.TarFile, name: str, data: bytes, mode: int) -> None:
    info = tarfile.TarInfo(name=name)
    info.size = len(data)
    info.mode = mode
    tf.addfile(info, BytesIO(data))


def build_release_bundle(image_gz_bytes: bytes, cf_team_domain: str, cf_aud: str) -> bytes:
    env_prod_content = (
        f"CF_ACCESS_TEAM_DOMAIN={cf_team_domain}\n"
        f"CF_ACCESS_AUD={cf_aud}\n"
    ).encode("utf-8")
    compose_bytes = COMPOSE_PROD_FILE.read_bytes()

    buf = BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        add_bytes_to_tar(tf, "image.tar.gz", image_gz_bytes, 0o600)
        add_bytes_to_tar(tf, "docker-compose.prod.yml", compose_bytes, 0o644)
        add_bytes_to_tar(tf, ".env.prod", env_prod_content, 0o600)
    return buf.getvalue()


def build_remote_deploy_command(remote_dir: str, owner: str, use_sudo: bool) -> str:
    sudo = "sudo -n " if use_sudo else ""
    q_dir = shlex.quote(remote_dir)
    q_data = shlex.quote(f"{remote_dir.rstrip('/')}/data")
    stage_dir = "/tmp/chronoledger-release-staging"
    q_stage = shlex.quote(stage_dir)

    steps = [
        "set -euo pipefail",
        "umask 077",
        f"rm -rf {q_stage}",
        f"mkdir -p {q_stage}",
        f"tar -xf - -C {q_stage}",
        f"gzip -dc {q_stage}/image.tar.gz | {sudo}docker load",
        f"{sudo}mkdir -p {q_data}",
        f"{sudo}install -m 0644 {q_stage}/docker-compose.prod.yml {q_dir}/docker-compose.prod.yml",
        f"{sudo}install -m 0600 {q_stage}/.env.prod {q_dir}/.env.prod",
    ]
    if owner:
        steps.append(f"{sudo}chown -R {shlex.quote(owner)} {q_dir}")
    steps.extend(
        [
            f"rm -rf {q_stage}",
            f"({sudo}docker network inspect web-net >/dev/null 2>&1 || {sudo}docker network create web-net)",
            f"{sudo}docker compose --project-directory {q_dir} -f {q_dir}/docker-compose.prod.yml up -d --force-recreate",
        ]
    )
    return " && ".join(steps)


def deploy_via_gcloud(bundle_bytes: bytes, remote_cmd: str, dry_run: bool) -> None:
    instance = os.environ["GCP_INSTANCE"].strip()
    zone = os.environ.get("GCP_ZONE", "").strip()
    project = os.environ.get("GCP_PROJECT", "").strip()
    use_iap = is_truthy(os.environ.get("GCP_USE_IAP", ""))

    flags: list[str] = []
    if zone:
        flags.extend(["--zone", zone])
    if project:
        flags.extend(["--project", project])
    if use_iap:
        flags.append("--tunnel-through-iap")

    ssh_passthrough = ["--", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]

    if dry_run:
        run(["gcloud", "compute", "ssh", instance, *flags, "--command", "echo connected", *ssh_passthrough])
        print(f"[dry-run] Would stream {len(bundle_bytes) / (1024 * 1024):.2f} MiB to {instance} and run:\n  {remote_cmd}")
        return

    run(
        ["gcloud", "compute", "ssh", instance, *flags, "--command", remote_cmd, *ssh_passthrough],
        input_bytes=bundle_bytes,
    )


def deploy_via_ssh(bundle_bytes: bytes, remote_cmd: str, dry_run: bool) -> None:
    host = os.environ["GCP_HOST"].strip()
    user = os.environ.get("GCP_USER", "").strip()
    port = os.environ.get("GCP_PORT", "22").strip() or "22"
    key_path = os.path.expanduser(os.environ.get("GCP_SSH_KEY_PATH", "").strip())

    target = f"{user}@{host}" if user else host
    ssh_opts = ["-p", port, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]
    if key_path:
        if not Path(key_path).exists():
            raise FileNotFoundError(f"SSH key not found: {key_path}")
        ssh_opts.extend(["-i", key_path])

    if dry_run:
        run(["ssh", *ssh_opts, target, "echo connected"])
        print(f"[dry-run] Would stream {len(bundle_bytes) / (1024 * 1024):.2f} MiB to {target} and run:\n  {remote_cmd}")
        return

    run(["ssh", *ssh_opts, target, remote_cmd], input_bytes=bundle_bytes)


def main() -> int:
    parser = argparse.ArgumentParser(description="Build chrono-tracker locally and deploy to GCP VM.")
    parser.add_argument("--skip-build", action="store_true", help=f"Skip `docker build` and deploy existing {IMAGE_TAG}.")
    parser.add_argument("--dry-run", action="store_true", help="Build and test SSH connection without modifying remote state.")
    args = parser.parse_args()

    env_path = REPO_ROOT / ".env"
    if not env_path.exists():
        print(f"Missing {env_path}. Copy .env.example to .env and fill in settings.", file=sys.stderr)
        return 1

    load_env_file(env_path)

    remote_dir = os.environ.get("GCP_REMOTE_DIR", "").strip()
    if not remote_dir:
        print("GCP_REMOTE_DIR is not set in .env.", file=sys.stderr)
        return 1

    cf_team_domain = normalize_team_domain(os.environ.get("CF_ACCESS_TEAM_DOMAIN", ""))
    cf_aud = os.environ.get("CF_ACCESS_AUD", "").strip()
    if not cf_team_domain or not cf_aud:
        print(
            "CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must both be set in .env before deploying to production.",
            file=sys.stderr,
        )
        return 1

    if not COMPOSE_PROD_FILE.exists():
        print(f"Missing {COMPOSE_PROD_FILE}.", file=sys.stderr)
        return 1

    owner = os.environ.get("GCP_REMOTE_OWNER", "").strip()
    use_sudo = is_truthy(os.environ.get("GCP_USE_SUDO", ""))

    if not args.skip_build:
        print(f"1/3 Building {IMAGE_TAG} locally (linux/amd64)...")
        run(["docker", "build", "--platform", "linux/amd64", "-t", IMAGE_TAG, "."], cwd=REPO_ROOT)
    else:
        print("1/3 Skipping Docker build (--skip-build).")

    print("2/3 Exporting and compressing Docker image + production config...")
    image_gz_bytes = export_compressed_image(IMAGE_TAG)
    bundle_bytes = build_release_bundle(image_gz_bytes, cf_team_domain, cf_aud)
    print(f"Packaged release bundle ({len(bundle_bytes) / (1024 * 1024):.2f} MiB compressed).")

    remote_cmd = build_remote_deploy_command(remote_dir, owner, use_sudo)

    print("3/3 Streaming release bundle and deploying to GCP...")
    if os.environ.get("GCP_INSTANCE", "").strip():
        deploy_via_gcloud(bundle_bytes, remote_cmd, args.dry_run)
    elif os.environ.get("GCP_HOST", "").strip():
        deploy_via_ssh(bundle_bytes, remote_cmd, args.dry_run)
    else:
        print("Set either GCP_INSTANCE (gcloud mode) or GCP_HOST (SSH mode) in .env.", file=sys.stderr)
        return 1

    print("Release complete.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
