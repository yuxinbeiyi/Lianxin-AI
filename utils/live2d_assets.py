"""Qt-free Live2D runtime asset resolution shared by the PyQt player and the HTTP player."""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNTIME_DIR = ROOT / "Live2D"
PLAYER_DIR = ROOT / "gui" / "galgame" / "live2d_web"


def load_runtime_config(directory=RUNTIME_DIR) -> dict[str, Path]:
    directory = Path(directory).resolve()
    config_file = directory / "config.json"
    if not config_file.is_file():
        raise FileNotFoundError("尚未准备 Live2D 本地资源，请按 docs/莲心Live2D接入说明.md 操作")
    config = json.loads(config_file.read_text(encoding="utf-8"))
    files = {key: (directory / config[key]).resolve() for key in ("model", "core")}
    files.update(pixi=directory / "pixi.min.js", display=directory / "cubism4.min.js")
    for path in files.values():
        if not path.is_file():
            raise FileNotFoundError(f"Live2D 资源不存在：{path}")
    return files


def model_root(files: dict[str, Path]) -> Path:
    """The directory the model3.json relative texture/motion paths resolve from."""
    return files["model"].parent


MESH_ROOT = RUNTIME_DIR / "mesh"


def load_player_config(directory=RUNTIME_DIR) -> dict:
    """Read the raw Live2D config and normalise the player selector."""
    directory = Path(directory).resolve()
    config_file = directory / "config.json"
    if not config_file.is_file():
        raise FileNotFoundError("尚未准备 Live2D 本地资源，请按 docs/莲心Live2D接入说明.md 操作")
    config = json.loads(config_file.read_text(encoding="utf-8"))
    player = config.get("player", "cubism")
    if player not in ("cubism", "mesh"):
        raise ValueError(f"不支持的 Live2D 播放器：{player!r}")
    config["player"] = player
    return config


def load_mesh_config(directory=RUNTIME_DIR) -> dict:
    """Resolve and validate the MeshAvatar package referenced by config.json."""
    directory = Path(directory).resolve()
    config = load_player_config(directory)
    if config["player"] != "mesh":
        raise ValueError("当前 Live2D 播放器不是 mesh")
    mesh = config.get("mesh")
    if not isinstance(mesh, dict):
        raise ValueError("Live2D 配置缺少 mesh 段")

    avatar_rel = str(mesh.get("avatar") or "").strip()
    if not avatar_rel:
        raise ValueError("Live2D 配置缺少 mesh.avatar")
    avatar_dir = (directory / avatar_rel).resolve()
    if directory not in avatar_dir.parents:
        raise ValueError("mesh.avatar 必须位于 Live2D 运行时目录内")

    rig = (avatar_dir / str(mesh.get("rig") or "rig.json")).resolve()
    workspace = (avatar_dir / str(mesh.get("workspace") or "workspace.json")).resolve()
    runtime = (avatar_dir / str(mesh.get("runtime") or "player/vendor/mesh-avatar.js")).resolve()
    assets_rel = str(mesh.get("assets") or "built/").strip().strip("/") + "/"
    assets_dir = (avatar_dir / assets_rel).resolve()

    for path in (rig, workspace, runtime, assets_dir):
        if avatar_dir not in path.parents:
            raise ValueError(f"MeshAvatar 资源路径越界：{path}")
    if not assets_dir.is_dir():
        raise FileNotFoundError(f"MeshAvatar 贴图目录不存在：{assets_dir}")

    required = {
        "rig": rig,
        "workspace": workspace,
        "runtime": runtime,
        "layers": assets_dir / "layers.json",
    }
    for name, path in required.items():
        if not path.is_file():
            raise FileNotFoundError(f"MeshAvatar 资源缺失（{name}）：{path}")

    return {
        "avatar_dir": avatar_dir,
        "rig": rig,
        "workspace": workspace,
        "runtime": runtime,
        "assets_dir": assets_dir,
        "assets_rel": assets_rel,
    }


def mesh_asset_root() -> Path:
    """The root used by the /api/live2d/mesh/avatar/* endpoint."""
    return load_mesh_config()["avatar_dir"]
