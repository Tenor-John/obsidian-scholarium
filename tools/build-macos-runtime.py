#!/usr/bin/env python3
"""Assemble the offline Apple Silicon runtime from pinned upstream archives."""

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
VERSION = "3.0.8-mac.1"
PLATFORM = "darwin-arm64"
NODE_DIST = "node-v22.22.0-darwin-arm64"
NODE_SHA256 = "5ed4db0fcf1eaf84d91ad12462631d73bf4576c1377e192d222e48026a902640"
PYTHON_SHA256 = "36a3944fac60849b70a557f7b3ae6bbe71ffd8776a903b836e9517067de83f65"


def copy_runtime(archive, expected_hash, prefix, destination, include):
    with archive.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != expected_hash:
            raise ValueError(f"Unexpected SHA-256: {archive}")
        source.seek(0)
        with tarfile.open(fileobj=source, mode="r|gz") as bundle:
            for member in bundle:
                parts = PurePosixPath(member.name).parts
                if not member.isfile() or not parts or parts[0] != prefix:
                    continue
                parts = parts[1:]
                if not parts or any(part in (".", "..") or "\\" in part or ":" in part for part in parts):
                    raise ValueError(f"Unsafe runtime path: {member.name}")
                if not include(PurePosixPath(*parts)):
                    continue
                target = destination.joinpath(*parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with bundle.extractfile(member) as payload, target.open("wb") as output:
                    shutil.copyfileobj(payload, output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node-archive", type=Path, required=True)
    parser.add_argument("--python-archive", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    output = args.out.resolve()
    output.mkdir(parents=True, exist_ok=True)
    manifest_path = output / f"scholarium-runtime-manifest-{VERSION}-{PLATFORM}.json"

    with tempfile.TemporaryDirectory(prefix="scholarium-pack-") as temporary:
        work = Path(temporary)
        node = work / "node"
        python = work / "python"
        copy_runtime(args.node_archive, NODE_SHA256, NODE_DIST, node,
                     lambda item: item.as_posix() in {"bin/node", "LICENSE"})
        copy_runtime(args.python_archive, PYTHON_SHA256, "python", python,
                     lambda item: item.parts[0] == "lib" or item.as_posix() == "bin/python3.12")
        # The verified pack format excludes links. Materialize the Python alias
        # as a regular Mach-O file and keep it beside the upstream executable.
        shutil.copyfile(python / "bin/python3.12", python / "bin/python3")

        licenses = work / "licenses"
        shutil.copytree(ROOT / "tools/runtime-licenses", licenses)
        shutil.copyfile(node / "LICENSE", licenses / "node.LICENSE.txt")
        shutil.copyfile(python / "lib/python3.12/LICENSE.txt", licenses / "python.LICENSE.txt")

        stage = work / "core"
        subprocess.run(["node", "tools/runtime-pack-assemble.js", "--baseline", str(ROOT),
                        "--platform", PLATFORM, "--node-dist", str(node), "--python-embed", str(python),
                        "--licenses", str(licenses), "--out", str(stage)], cwd=ROOT, check=True)
        manifest_path.write_bytes((json.dumps({
            "schema": "scholarium-runtime-pack/1", "version": VERSION, "platform": PLATFORM,
            "createdAt": "2026-12-05T00:00:00.000Z", "packs": [],
        }, indent=2) + "\n").encode("utf-8"))
        subprocess.run(["node", "tools/runtime-pack-build.js", "--name", "core",
                        "--version", VERSION, "--platform", PLATFORM, "--from", str(stage),
                        "--out", str(output), "--manifest", str(manifest_path)], cwd=ROOT, check=True)
    print("Manifest SHA-256:", hashlib.sha256(manifest_path.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()

