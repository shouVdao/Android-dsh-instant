#!/usr/bin/env python3
"""Build libdsh_tawcroot.so for the APK from the pinned tawc commit in lock.json.

Compiles upstream tawcroot production sources verbatim with the pinned Android NDK
on Linux, macOS, or Windows. Verifies the source archive SHA-256 before extraction
and audits every produced ELF binary (64-bit ET_EXEC, zero PT_INTERP / DT_NEEDED,
16 KiB PT_LOAD alignment, expected image base).

Output: runtime-builder/out/linux-userland/jniLibs/<abi>/libdsh_tawcroot.so + manifest.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

HERE = Path(__file__).resolve().parent
RUNTIME_BUILDER = HERE.parent
REPO_ROOT = RUNTIME_BUILDER.parent
LOCK_FILE = HERE / "lock.json"

ABIS = {
    "arm64-v8a": ("aarch64", 183, 0x2000000000),
    "x86_64": ("x86_64", 62, 0x40000000),
}

COMPILE_FLAGS = [
    "-O2",
    "-fno-strict-aliasing",
    "-fno-stack-protector",
    "-fvisibility=hidden",
    "-fno-exceptions",
    "-fno-asynchronous-unwind-tables",
    "-ffreestanding",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-Wframe-larger-than=1024",
    "-Iinclude",
]

LINK_FLAGS = [
    "-static",
    "-nostdlib",
    "-nostartfiles",
    "-Wl,--build-id=none",
    "-Wl,-z,noexecstack",
    "-Wl,-z,relro",
    "-Wl,-z,max-page-size=16384",
]

HOSTS = {"linux": "linux-x86_64", "darwin": "darwin-x86_64", "win32": "windows-x86_64"}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def audit_elf(path: Path, abi: str) -> dict[str, object]:
    data = path.read_bytes()
    if data[:4] != b"\x7fELF":
        raise ValueError(f"{abi}: output is not an ELF binary")
    if data[4] != 2 or data[5] != 1:
        raise ValueError(f"{abi}: expected 64-bit little-endian ELF")
    _, e_type, e_machine, _, e_entry, e_phoff, _, _, _, e_phentsize, e_phnum, _, _, _ = (
        struct.unpack_from("<16sHHIQQQIHHHHHH", data, 0)
    )
    _, expected_machine, expected_base = ABIS[abi]
    if e_type != 2 or e_machine != expected_machine:
        raise ValueError(
            f"{abi}: expected ET_EXEC (2) machine {expected_machine}, got type={e_type} machine={e_machine}"
        )
    loads = []
    for index in range(e_phnum):
        off = e_phoff + index * e_phentsize
        p_type, _, p_offset, p_vaddr, _, p_filesz, _, p_align = struct.unpack_from("<IIQQQQQQ", data, off)
        if p_type == 3:
            raise ValueError(f"{abi}: PT_INTERP must be absent for static freestanding binary")
        if p_type == 2:
            raise ValueError(f"{abi}: PT_DYNAMIC must be absent for static freestanding binary")
        if p_type == 1:
            loads.append((p_offset, p_vaddr, p_align))
    if not loads:
        raise ValueError(f"{abi}: missing PT_LOAD segments")
    for p_offset, p_vaddr, p_align in loads:
        if p_align < 16384 or p_align % 16384 != 0 or (p_vaddr - p_offset) % 16384 != 0:
            raise ValueError(f"{abi}: PT_LOAD segment is not 16 KiB aligned")
    if not (expected_base <= e_entry <= expected_base + 0x100000):
        raise ValueError(f"{abi}: entry point {hex(e_entry)} outside expected image base {hex(expected_base)}")
    return {
        "abi": abi,
        "path": f"jniLibs/{abi}/{path.name}",
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
    }


def cached_archive(source: dict, cache: Path, supplied: Path | None = None, offline: bool = False) -> Path:
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / f"{source['commit']}.zip"
    if supplied is None and target.exists():
        if sha256_file(target) != source["archiveSha256"]:
            raise ValueError("cached tawc archive SHA-256 mismatch; delete cache or pass --archive")
        return target
    if supplied is None and offline:
        raise ValueError("no cached tawc archive and --offline set; pass --archive")
    pending = cache / f"{source['commit']}.zip.part"
    try:
        stream = (
            supplied.open("rb")
            if supplied is not None
            else urllib.request.urlopen(source["archiveUrl"], timeout=60)
        )
        with stream, pending.open("wb") as out:
            shutil.copyfileobj(stream, out)
        if sha256_file(pending) != source["archiveSha256"]:
            raise ValueError("downloaded tawc archive SHA-256 mismatch")
        os.replace(pending, target)
    finally:
        pending.unlink(missing_ok=True)
    return target


def extract_source(archive: Path, source: dict, destination: Path) -> Path:
    prefix = f"{source['archiveRoot']}/"
    with zipfile.ZipFile(archive) as zipped:
        for member in zipped.infolist():
            if not member.filename.startswith(prefix) or member.is_dir():
                continue
            rel = member.filename[len(prefix) :]
            if rel != "LICENSE.MIT" and not rel.startswith(("tawcroot/src/", "tawcroot/include/")):
                continue
            target = destination / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            with zipped.open(member) as incoming, target.open("wb") as outgoing:
                shutil.copyfileobj(incoming, outgoing)
    return destination / "tawcroot"


def resolve_ndk(source: dict, explicit: str | None) -> Path:
    if explicit:
        return Path(explicit).resolve()
    env_ndk = os.environ.get("ANDROID_NDK_HOME") or os.environ.get("ANDROID_NDK_ROOT")
    if env_ndk:
        return Path(env_ndk).resolve()
    sdk = os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT")
    local_props = REPO_ROOT / "android" / "local.properties"
    if not sdk and local_props.is_file():
        for line in local_props.read_text(encoding="utf-8").splitlines():
            if line.startswith("sdk.dir="):
                sdk = line[len("sdk.dir=") :].replace("\\:", ":").replace("\\\\", "\\")
                break
    if not sdk:
        raise ValueError("cannot locate Android NDK: pass --ndk or set ANDROID_NDK_HOME / ANDROID_HOME")
    return (Path(sdk) / "ndk" / source["ndkVersion"]).resolve()


def resolve_toolchain(ndk: Path, source: dict) -> dict[str, Path]:
    host = HOSTS.get(sys.platform)
    if host is None or platform.machine().lower() not in ("x86_64", "amd64", "arm64", "aarch64"):
        raise ValueError(f"unsupported build host {sys.platform}/{platform.machine()}")
    props_file = ndk / "source.properties"
    if not props_file.is_file():
        raise ValueError(f"NDK directory missing source.properties: {ndk}")
    props: dict[str, str] = {}
    for line in props_file.read_text(encoding="utf-8").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            props[k.strip()] = v.strip()
    if props.get("Pkg.Revision") != source["ndkVersion"]:
        raise ValueError(
            f"NDK version mismatch: expected {source['ndkVersion']}, found {props.get('Pkg.Revision')}"
        )
    bin_dir = ndk / "toolchains" / "llvm" / "prebuilt" / host / "bin"
    suffix = ".exe" if sys.platform == "win32" else ""
    tools = {name: bin_dir / f"{name}{suffix}" for name in ("clang", "llvm-strip")}
    for path in tools.values():
        if not path.is_file():
            raise ValueError(f"missing NDK tool: {path}")
    return tools


def publish_dir(staged: Path, output: Path) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    previous = output.with_name(output.name + ".previous")
    shutil.rmtree(previous, ignore_errors=True)
    if output.exists():
        os.replace(output, previous)
    try:
        os.replace(staged, output)
    except BaseException:
        if previous.exists() and not output.exists():
            os.replace(previous, output)
        raise
    shutil.rmtree(previous, ignore_errors=True)


def build(
    abis: list[str],
    ndk_arg: str | None = None,
    archive_arg: Path | None = None,
    offline: bool = False,
    output_dir: Path | None = None,
) -> Path:
    lock = json.loads(LOCK_FILE.read_text(encoding="utf-8"))
    source = lock["tawcroot"]
    lib_name = source["libraryName"]
    ndk = resolve_ndk(source, ndk_arg)
    tools = resolve_toolchain(ndk, source)
    archive = cached_archive(source, RUNTIME_BUILDER / ".cache" / "linux-userland", archive_arg, offline)
    output = output_dir or (RUNTIME_BUILDER / "out" / "linux-userland")
    work = RUNTIME_BUILDER / ".work"
    work.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="tawcroot-", dir=work) as scratch_str:
        scratch = Path(scratch_str)
        src = extract_source(archive, source, scratch / "source")
        staged = scratch / "out"
        artifacts = []
        for abi in abis:
            arch, _, base = ABIS[abi]
            compile_flags = (
                [f"--target={arch}-linux-android{source['androidApi']}"]
                + COMPILE_FLAGS
                + (["-mno-outline-atomics"] if arch == "aarch64" else [])
            )
            link_flags = (
                [f"--target={arch}-linux-android{source['androidApi']}", "-fuse-ld=lld"]
                + LINK_FLAGS
                + [f"-Wl,--image-base={hex(base)}", f"-Wl,-soname,{lib_name}"]
            )
            sources = source["cSources"] + [
                f"src/arch/{arch}_stub.S",
                f"src/arch/{arch}_loader_jump.S",
            ]
            objects_dir = scratch / "objects" / abi
            objects_dir.mkdir(parents=True)
            obj_paths: list[str] = []
            for rel in sources:
                obj = objects_dir / f"{Path(rel).name}.o"
                subprocess.run(
                    [str(tools["clang"]), *compile_flags, "-c", rel, "-o", str(obj)],
                    cwd=src,
                    check=True,
                )
                obj_paths.append(str(obj))
            artifact = staged / "jniLibs" / abi / lib_name
            artifact.parent.mkdir(parents=True)
            subprocess.run(
                [str(tools["clang"]), *link_flags, *obj_paths, "-o", str(artifact)],
                cwd=src,
                check=True,
            )
            subprocess.run([str(tools["llvm-strip"]), str(artifact)], check=True)
            artifacts.append(audit_elf(artifact, abi))

        manifest = {
            "schema": 1,
            "libraryName": lib_name,
            "source": {k: source[k] for k in ("repo", "commit", "archiveSha256")},
            "ndkVersion": source["ndkVersion"],
            "androidApi": source["androidApi"],
            "artifacts": artifacts,
        }
        (staged / "tawcroot-manifest.json").write_text(
            json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        publish_dir(staged, output)
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description="Build libdsh_tawcroot.so from the pinned tawc commit")
    parser.add_argument("--abi", action="append", choices=sorted(ABIS), help="target ABI (repeatable; default all)")
    parser.add_argument("--ndk", help="path to Android NDK (default ANDROID_NDK_HOME or SDK ndk/<pinned>)")
    parser.add_argument("--archive", type=Path, help="local pinned tawc source zip (SHA-256 verified)")
    parser.add_argument("--offline", action="store_true", help="never download from the network")
    parser.add_argument("--out", type=Path, help="override output directory")
    args = parser.parse_args()
    abis = args.abi or list(ABIS.keys())
    try:
        output = build(abis, args.ndk, args.archive, args.offline, args.out)
    except Exception as exc:
        print(f"build-tawcroot failed: {exc}", file=sys.stderr)
        return 1
    print(f"tawcroot built -> {output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
