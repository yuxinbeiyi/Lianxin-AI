"""Unpack a RuiC-2D .yxavatar package into the Live2D runtime directory.

This is a one-time asset preparation helper. It does not modify the existing
Cubism model under Live2D/model and does not change Live2D/config.json.
"""

from __future__ import annotations

import argparse
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_SOURCE = Path(r"E:\Desktop\psd2live-\RuiC-2D-main\output\莲心立绘.yxavatar")
DEFAULT_TARGET = ROOT / "Live2D" / "mesh" / "lianxin-yxavatar"
REQUIRED = (
    "avatar.json",
    "rig.json",
    "workspace.json",
    "built/layers.json",
    "player/vendor/mesh-avatar.js",
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Prepare a MeshAvatar avatar package for Lianxin AI")
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE, help="source .yxavatar file")
    parser.add_argument("--target", type=Path, default=DEFAULT_TARGET, help="runtime unpack directory")
    parser.add_argument("--force", action="store_true", help="overwrite a non-empty target directory")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    source = args.source.resolve()
    target = args.target.resolve()

    if not source.is_file():
        raise SystemExit(f"源角色包不存在：{source}")
    if not zipfile.is_zipfile(source):
        raise SystemExit(f"源角色包不是有效 ZIP：{source}")
    if target == source or target == source.parent:
        raise SystemExit("解包目标不能是源文件本身或源目录")

    if target.exists() and any(target.iterdir()) and not args.force:
        raise SystemExit(f"目标目录非空，未覆盖：{target}（确认覆盖请加 --force）")
    target.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(source) as archive:
        names = archive.namelist()
        manifest = json.loads(archive.read("avatar.json").decode("utf-8"))
        if manifest.get("format") != "mesh-avatar":
            raise SystemExit(f"不支持的角色格式：{manifest.get('format')!r}")
        missing = [name for name in REQUIRED if name not in names]
        if missing:
            raise SystemExit("角色包缺少必要文件：" + ", ".join(missing))
        archive.extractall(target)

    downloaded = sum(1 for path in target.rglob("*") if path.is_file())
    total = sum(path.stat().st_size for path in target.rglob("*") if path.is_file())
    print(f"解包完成：{target}")
    print(f"角色名：{manifest.get('name', '')}  文件数：{downloaded}  总字节：{total}")
    for name in REQUIRED:
        print(f"  [OK] {name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
