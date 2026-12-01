# 莲心 Live2D 运行资产（MeshAvatar）

当前正式运行目录：`E:\Desktop\Lianxin-AI\Live2D`。启动器与角色窗口默认从这里读取资源。

- `config.json`：播放器选择（固定 `mesh`）与 MeshAvatar 资产路径，以此目录为基准，不依赖启动时的工作目录。
- `mesh/lianxin-yxavatar/`：RuiC「莲心立绘」`.yxavatar` 解包后的 MeshAvatar 资产（`rig.json`、`workspace.json`、`built/` 贴图与分层、运行时）。原始 `.yxavatar` 包不在仓库内，`tools/prepare_mesh_avatar.py` 仅用于将来从源包重新解包更新资产（需显式指定 `--source`）。
- `gui/galgame/live2d_web/mesh/`：MeshAvatar 播放页、气泡素材与诊断入口，随源码提交。
- `mesh` 模式不加载包内 `voice.wav`，说话动作由莲心 TTS 状态驱动；音频级口型尚未接入。

## 旧版 Cubism 资源已移除（2026-12-01）

已删除不再使用的 Cubism v17 回退资产：`Live2D/model/`、`live2dcubismcore.min.js`、`pixi.min.js`、`cubism4.min.js` 及两个 LICENSE、旧播放器 `gui/galgame/live2d_web/index.html` 与 `app.js`，以及更早的未入库副本 `assets/live2d/`。后端 `/api/live2d/html` 现在只提供 MeshAvatar 播放器，`config.json` 的 `player` 只能是 `mesh`。

本目录的模型与 MeshAvatar 解包资产已随仓库提交（2026-11-27 起），clone 后即可直接运行，无需再复制本机目录。这些资源仍是本机既有的第三方资产：对外公开发布前须单独确认模型及运行时的授权条件，不能把它们当成项目自有开源代码。

完整使用与重新准备步骤见 `docs/莲心Live2D接入说明.md`。
