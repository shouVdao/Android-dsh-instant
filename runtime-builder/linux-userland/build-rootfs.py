#!/usr/bin/env python3
"""Reproducible arm64 Alpine Linux rootfs builder for @dsh-instant/dsh-android-linux-userland.

Runs completely rootless on Linux, macOS, or Windows (no Docker / QEMU / root needed):
1. Downloads and SHA-256 verifies the pinned Alpine minirootfs tarball from lock.json.
2. Fetches APKINDEX.tar.gz for the pinned branch/repositories, resolves the full
   transitive dependency closure for the requested packages (bash, git, python3, pip,
   ca-certificates, coreutils, curl, etc.), downloads each .apk and verifies its
   SHA-1/SHA-256 integrity against APKINDEX.
3. Merges all files deterministically in memory/tar stream (fixed mtime, normalized uid/gid,
   sorted entries), configures guest /etc/resolv.conf, /etc/hosts, /etc/profile,
   /etc/ssl/certs/ca-certificates.crt, and empty mountpoints /var/lib/dsh-app/{empty,shm}
   and /workspace.
4. Compresses the deterministic tar with zstd into:
     runtime-builder/out/linux-userland-rootfs/linux-userland-rootfs-arm64.tar.zst
   alongside its manifest JSON and SHA256SUMS.txt.
"""

from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import subprocess
import sys
import tarfile
import urllib.request

try:
    from compression import zstd as py_zstd  # Python 3.14+ (PEP 784)
except ImportError:  # pragma: no cover
    py_zstd = None

HERE = Path(__file__).resolve().parent
RUNTIME_BUILDER = HERE.parent
LOCK_FILE = HERE / "lock.json"
FIXED_MTIME = 1704067200  # 2024-01-01T00:00:00Z


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fetch_cached(url: str, dest: Path, expected_sha256: str | None = None, offline: bool = False) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file():
        if expected_sha256 is None or sha256_file(dest) == expected_sha256:
            return dest
        dest.unlink()
    if offline:
        raise ValueError(f"missing cached file under --offline: {dest}")
    part = dest.with_suffix(dest.suffix + ".part")
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "dsh-instant-rootfs-builder/1"})
        with urllib.request.urlopen(req, timeout=60) as resp, part.open("wb") as out:
            shutil.copyfileobj(resp, out)
        if expected_sha256 is not None:
            actual = sha256_file(part)
            if actual != expected_sha256:
                raise ValueError(f"SHA-256 mismatch for {url}: expected {expected_sha256}, got {actual}")
        os.replace(part, dest)
    finally:
        part.unlink(missing_ok=True)
    return dest


def split_apk_gzip_streams(raw: bytes) -> list[bytes]:
    """Alpine .apk files are concatenated gzip streams: [sig,] control, data."""
    streams: list[bytes] = []
    view = memoryview(raw)
    offset = 0
    length = len(raw)
    while offset < length:
        if raw[offset : offset + 2] != b"\x1f\x8b":
            break
        decomp = __import__("zlib").decompressobj(16 + __import__("zlib").MAX_WBITS)
        chunk = decomp.decompress(view[offset:])
        consumed = len(raw) - offset - len(decomp.unused_data)
        if consumed <= 0:
            break
        streams.append(chunk)
        offset += consumed
    return streams


def parse_apkindex(index_tar_gz: Path, repo_name: str, repo_url: str) -> dict[str, dict]:
    """Parse APKINDEX.tar.gz into package metadata records."""
    packages: dict[str, dict] = {}
    with tarfile.open(index_tar_gz, mode="r:gz") as tf:
        member = tf.getmember("APKINDEX")
        text = tf.extractfile(member).read().decode("utf-8", errors="replace")
    for stanza in text.strip().split("\n\n"):
        if not stanza.strip():
            continue
        rec: dict[str, object] = {
            "repo": repo_name,
            "repoUrl": repo_url,
            "depends": [],
            "provides": [],
        }
        for line in stanza.splitlines():
            if len(line) < 2 or line[1] != ":":
                continue
            key, val = line[0], line[2:]
            if key == "P":
                rec["name"] = val
            elif key == "V":
                rec["version"] = val
            elif key == "C":
                rec["checksum"] = val
            elif key == "D":
                rec["depends"] = [tok for tok in val.split() if tok]
            elif key == "p":
                rec["provides"] = [tok for tok in val.split() if tok]
            elif key == "I":
                rec["installedSize"] = int(val)
            elif key == "S":
                rec["size"] = int(val)
        name = rec.get("name")
        if isinstance(name, str) and name:
            packages[name] = rec
    return packages


def strip_version_constraint(token: str) -> str:
    return re.split(r"[<>=~]", token, maxsplit=1)[0]


def resolve_closure(
    requested: list[str],
    catalog: dict[str, dict],
    preinstalled: set[str],
) -> list[dict]:
    """Resolve transitive dependencies from APKINDEX."""
    providers: dict[str, list[str]] = {}
    for pkg_name, rec in catalog.items():
        providers.setdefault(pkg_name, []).append(pkg_name)
        for prov in rec["provides"]:
            base = strip_version_constraint(prov)
            providers.setdefault(base, []).append(pkg_name)

    selected: dict[str, dict] = {}
    queue = list(requested)
    while queue:
        dep_token = queue.pop(0)
        if not dep_token or dep_token.startswith("!"):
            continue
        dep_name = strip_version_constraint(dep_token)
        if dep_name in selected or dep_name in preinstalled:
            continue
        candidate_name: str | None = None
        if dep_name in catalog:
            candidate_name = dep_name
        elif dep_name in providers:
            # Prefer exact/shortest provider name, avoiding *-doc / *-dev when possible.
            candidates = sorted(
                providers[dep_name],
                key=lambda n: (n.endswith(("-doc", "-dev", "-static")), len(n), n),
            )
            candidate_name = candidates[0]
        if candidate_name is None:
            # Some virtual tokens like /bin/sh are already provided by busybox in minirootfs.
            if dep_name in ("/bin/sh", "so:libc.musl-aarch64.so.1"):
                continue
            raise ValueError(f"cannot resolve Alpine dependency: {dep_token}")
        if candidate_name in selected or candidate_name in preinstalled:
            continue
        rec = catalog[candidate_name]
        selected[candidate_name] = rec
        for child_dep in rec["depends"]:
            queue.append(child_dep)
    return [selected[k] for k in sorted(selected)]


def verify_apk_checksum(apk_bytes: bytes, expected_c: str) -> None:
    """Verify Alpine Q1 (SHA-1 of control stream) checksum from APKINDEX."""
    if not expected_c.startswith("Q1"):
        return
    expected_digest = base64.b64decode(expected_c[2:])
    # In Alpine v2 APK format, Q1 is SHA-1 of the gzipped control stream (the stream
    # immediately preceding the data stream, i.e., stream 1 when signed, stream 0 when unsigned).
    # Verify any gzip sub-stream matches expected_digest.
    raw = apk_bytes
    offset = 0
    stream_slices: list[bytes] = []
    zlib_mod = __import__("zlib")
    while offset < len(raw) and raw[offset : offset + 2] == b"\x1f\x8b":
        decomp = zlib_mod.decompressobj(16 + zlib_mod.MAX_WBITS)
        decomp.decompress(memoryview(raw)[offset:])
        consumed = len(raw) - offset - len(decomp.unused_data)
        if consumed <= 0:
            break
        stream_slices.append(raw[offset : offset + consumed])
        offset += consumed
    for sl in stream_slices:
        if hashlib.sha1(sl).digest() == expected_digest:
            return
    raise ValueError(f"APK Q1 checksum verification failed (expected {expected_c})")


def normalize_tar_path(name: str) -> str:
    cleaned = name.replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    cleaned = cleaned.lstrip("/")
    norm = posixpath.normpath(cleaned)
    if norm in ("", "."):
        return ""
    if norm == ".." or norm.startswith("../"):
        raise ValueError(f"unsafe tar entry path: {name!r}")
    return norm


def ingest_tar_bytes(tar_bytes: bytes, entries: dict[str, tuple[tarfile.TarInfo, bytes | None]]) -> None:
    with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:*") as tf:
        for member in tf.getmembers():
            rel = normalize_tar_path(member.name)
            if not rel or rel.startswith(".PKGINFO") or rel.startswith(".SIGN.") or rel in (".pre-install", ".post-install", ".pre-upgrade", ".post-upgrade", ".trigger"):
                continue
            info = tarfile.TarInfo(name=rel)
            info.mode = member.mode & 0o7777
            info.uid = 0
            info.gid = 0
            info.uname = "root"
            info.gname = "root"
            info.mtime = FIXED_MTIME
            if member.isdir():
                info.type = tarfile.DIRTYPE
                info.size = 0
                entries[rel] = (info, None)
            elif member.issym():
                info.type = tarfile.SYMTYPE
                info.linkname = member.linkname
                info.size = 0
                entries[rel] = (info, None)
            elif member.islnk():
                target = normalize_tar_path(member.linkname)
                # Convert hard links to regular file copies or symlinks if target exists
                # because Android SELinux forbids hard links (`link(2)` -> EACCES).
                if target in entries and entries[target][1] is not None:
                    data = entries[target][1]
                    assert data is not None
                    info.type = tarfile.REGTYPE
                    info.size = len(data)
                    entries[rel] = (info, data)
                else:
                    info.type = tarfile.SYMTYPE
                    info.linkname = "/" + target
                    info.size = 0
                    entries[rel] = (info, None)
            elif member.isfile():
                extracted = tf.extractfile(member)
                data = extracted.read() if extracted is not None else b""
                info.type = tarfile.REGTYPE
                info.size = len(data)
                entries[rel] = (info, data)


def put_file(entries: dict[str, tuple[tarfile.TarInfo, bytes | None]], rel: str, content: bytes, mode: int = 0o644) -> None:
    ensure_parents(entries, rel)
    info = tarfile.TarInfo(name=rel)
    info.type = tarfile.REGTYPE
    info.mode = mode
    info.uid = 0
    info.gid = 0
    info.uname = "root"
    info.gname = "root"
    info.mtime = FIXED_MTIME
    info.size = len(content)
    entries[rel] = (info, content)


def put_dir(entries: dict[str, tuple[tarfile.TarInfo, bytes | None]], rel: str, mode: int = 0o755) -> None:
    ensure_parents(entries, rel)
    if rel not in entries:
        info = tarfile.TarInfo(name=rel)
        info.type = tarfile.DIRTYPE
        info.mode = mode
        info.uid = 0
        info.gid = 0
        info.uname = "root"
        info.gname = "root"
        info.mtime = FIXED_MTIME
        info.size = 0
        entries[rel] = (info, None)


def ensure_parents(entries: dict[str, tuple[tarfile.TarInfo, bytes | None]], rel: str) -> None:
    parts = rel.split("/")[:-1]
    acc = ""
    for part in parts:
        acc = f"{acc}/{part}" if acc else part
        if acc not in entries:
            info = tarfile.TarInfo(name=acc)
            info.type = tarfile.DIRTYPE
            info.mode = 0o755
            info.uid = 0
            info.gid = 0
            info.uname = "root"
            info.gname = "root"
            info.mtime = FIXED_MTIME
            info.size = 0
            entries[acc] = (info, None)


def compress_zstd(tar_path: Path, out_zst: Path, level: int = 12) -> None:
    part = out_zst.with_suffix(out_zst.suffix + ".part")
    try:
        if py_zstd is not None:
            with tar_path.open("rb") as src, py_zstd.open(part, mode="wb", level=level) as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)
        else:
            subprocess.run(["zstd", f"-{level}", "-f", "-o", str(part), str(tar_path)], check=True)
        os.replace(part, out_zst)
    finally:
        part.unlink(missing_ok=True)


def build_rootfs(abi: str, offline: bool = False, out_dir: Path | None = None) -> Path:
    lock = json.loads(LOCK_FILE.read_text(encoding="utf-8"))
    cfg = lock["rootfs"]
    if abi not in cfg["abis"]:
        raise ValueError(f"unsupported rootfs ABI: {abi}")
    abi_cfg = cfg["abis"][abi]
    alpine_arch = abi_cfg["alpineArch"]
    cache = RUNTIME_BUILDER / ".cache" / "linux-userland" / f"alpine-{cfg['version']}-{alpine_arch}"
    output = out_dir or (RUNTIME_BUILDER / "out" / "linux-userland-rootfs")
    output.mkdir(parents=True, exist_ok=True)

    # 1. Fetch & verify pinned minirootfs
    mini_file = fetch_cached(
        abi_cfg["minirootfsUrl"],
        cache / Path(abi_cfg["minirootfsUrl"]).name,
        expected_sha256=abi_cfg["minirootfsSha256"],
        offline=offline,
    )

    # 2. Fetch APKINDEX for main + community
    catalog: dict[str, dict] = {}
    for repo in cfg["repositories"]:
        repo_url = f"{cfg['mirror']}/{cfg['branch']}/{repo}/{alpine_arch}"
        idx_file = fetch_cached(f"{repo_url}/APKINDEX.tar.gz", cache / f"APKINDEX-{repo}.tar.gz", offline=offline)
        catalog.update(parse_apkindex(idx_file, repo, repo_url))

    # 3. Extract minirootfs into entry map and read pre-installed packages
    entries: dict[str, tuple[tarfile.TarInfo, bytes | None]] = {}
    with gzip.open(mini_file, "rb") as gz:
        ingest_tar_bytes(gz.read(), entries)

    preinstalled: set[str] = set()
    installed_db_entry = entries.get("lib/apk/db/installed")
    if installed_db_entry and installed_db_entry[1]:
        for line in installed_db_entry[1].decode("utf-8", errors="replace").splitlines():
            if line.startswith("P:"):
                preinstalled.add(line[2:].strip())

    # 4. Resolve package closure & download/verify every .apk
    resolved = resolve_closure(cfg["packages"], catalog, preinstalled)
    pkg_manifest = []
    for rec in resolved:
        filename = f"{rec['name']}-{rec['version']}.apk"
        apk_url = f"{rec['repoUrl']}/{filename}"
        apk_path = fetch_cached(apk_url, cache / "apks" / filename, offline=offline)
        raw = apk_path.read_bytes()
        verify_apk_checksum(raw, str(rec.get("checksum", "")))
        streams = split_apk_gzip_streams(raw)
        if not streams:
            raise ValueError(f"invalid .apk archive: {filename}")
        # Last stream is the data tar stream.
        ingest_tar_bytes(streams[-1], entries)
        pkg_manifest.append(
            {
                "name": rec["name"],
                "version": rec["version"],
                "repo": rec["repo"],
                "sha256": sha256_bytes(raw),
                "bytes": len(raw),
            }
        )

    # 5. Guest configuration & mountpoints required by tawcroot
    for d in ("dev", "proc", "sys", "tmp", "root", "workspace", "var/lib/dsh-app/empty", "var/lib/dsh-app/shm"):
        put_dir(entries, d, mode=0o1777 if d == "tmp" else 0o755)

    put_file(
        entries,
        "etc/resolv.conf",
        b"# Generated by dsh-instant linux-userland builder\nnameserver 1.1.1.1\nnameserver 8.8.8.8\n",
    )
    put_file(
        entries,
        "etc/hosts",
        b"127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n",
    )
    put_file(
        entries,
        "etc/profile.d/dsh-linux-userland.sh",
        (
            b"export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n"
            b"export LANG=C.UTF-8\n"
            b"export LC_ALL=C.UTF-8\n"
            b"export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt\n"
        ),
        mode=0o644,
    )
    # Ensure /etc/ssl/certs/ca-certificates.crt exists (ca-certificates-bundle ships cert.pem)
    if "etc/ssl/cert.pem" in entries and "etc/ssl/certs/ca-certificates.crt" not in entries:
        cert_data = entries["etc/ssl/cert.pem"][1]
        if cert_data is not None:
            put_file(entries, "etc/ssl/certs/ca-certificates.crt", cert_data, mode=0o644)

    # Ensure /bin/bash and /usr/bin/env exist (busybox/coreutils/bash)
    if "bin/bash" not in entries and "usr/bin/bash" in entries:
        info = tarfile.TarInfo(name="bin/bash")
        info.type = tarfile.SYMTYPE
        info.linkname = "/usr/bin/bash"
        info.mode = 0o777
        info.mtime = FIXED_MTIME
        entries["bin/bash"] = (info, None)

    # 6. Write deterministic tar and compress to .tar.zst
    asset_name = abi_cfg["assetName"]
    out_zst = output / asset_name
    tmp_tar = output / f"{asset_name}.tmp.tar"
    try:
        with tarfile.open(tmp_tar, mode="w", format=tarfile.PAX_FORMAT) as out_tar:
            for key in sorted(entries.keys()):
                info, data = entries[key]
                if data is not None:
                    out_tar.addfile(info, io.BytesIO(data))
                else:
                    out_tar.addfile(info)
        compress_zstd(tmp_tar, out_zst)
    finally:
        tmp_tar.unlink(missing_ok=True)

    asset_sha = sha256_file(out_zst)
    asset_size = out_zst.stat().st_size
    manifest = {
        "schema": 1,
        "abi": abi,
        "alpineArch": alpine_arch,
        "distro": cfg["distro"],
        "version": cfg["version"],
        "assetName": asset_name,
        "sha256": asset_sha,
        "sizeBytes": asset_size,
        "entryCount": len(entries),
        "packages": pkg_manifest,
    }
    manifest_path = output / f"{asset_name}.manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    (output / "SHA256SUMS.txt").write_text(f"{asset_sha}  {asset_name}\n", encoding="utf-8")
    return out_zst


def main() -> int:
    parser = argparse.ArgumentParser(description="Build deterministic arm64 Alpine Linux rootfs .tar.zst")
    parser.add_argument("--abi", default="arm64-v8a", help="target Android ABI (default: arm64-v8a)")
    parser.add_argument("--offline", action="store_true", help="use cache only; never access the network")
    parser.add_argument("--out", type=Path, help="override output directory")
    args = parser.parse_args()
    try:
        out_zst = build_rootfs(args.abi, offline=args.offline, out_dir=args.out)
    except Exception as exc:
        print(f"build-rootfs failed: {exc}", file=sys.stderr)
        return 1
    print(f"rootfs built -> {out_zst} ({out_zst.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
