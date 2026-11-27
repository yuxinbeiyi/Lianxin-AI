# 莲心 Live2D 本机运行资产

当前正式运行目录：`E:\Desktop\Lianxin-AI\Live2D`。启动器与角色窗口默认从这里读取资源，不再依赖 `assets/live2d` 或娜迦参考目录。

- `config.json`：模型和 Core 的相对路径，以此目录为基准，不依赖启动时的工作目录。
- `model/`：当前已验收 v17 的模型、贴图、表情与动作。导出文件名仍沿用 `v14___Layout`，不代表模型版本退回。
- `live2dcubismcore.min.js`：从本机原先使用的 Core 复制，保留原文件版权和许可声明；仅用于本机运行，不作为项目自有开源代码发布。
- `pixi.min.js`、`cubism4.min.js` 及对应 LICENSE：现有播放器依赖的原样副本。

迁移只复制资产，未改动口型、摆臂或模型内容；旧目录与 PSD2Live/Krita 源工程均保留。播放器界面代码仍位于 `gui/galgame/live2d_web/`，不必复制到资产目录。

本目录的模型、Core、MeshAvatar 解包资产与生成配置已随仓库提交（2026-11-27 起），clone 后即可直接运行，无需再复制本机目录。这些资源仍是本机既有的第三方资产：对外公开发布前须单独确认模型及 Live2D Core 的授权条件，不能把它们当成项目自有开源代码。

完整使用与重新准备步骤见 `docs/莲心Live2D接入说明.md`。

## 双播放器切换（2026-11-23 新增）

`config.json` 新增 `player` 字段，取值为 `cubism`（默认，现有 v17 模型）或 `mesh`（RuiC-2D 导出的「莲心立绘」）。后端 `/api/live2d/html` 按该字段选择播放器，Tauri 窗口层无需改动。

- `mesh/`：RuiC `.yxavatar` 解包后的 MeshAvatar 资产，已随仓库提交。原始 `.yxavatar` 包不在仓库内，`tools/prepare_mesh_avatar.py` 仅用于将来从源包重新解包更新资产（需显式指定 `--source`）。
- `gui/galgame/live2d_web/mesh/`：新增 MeshAvatar 播放页，协议与现有播放器一致。
- `mesh` 模式不加载包内 `voice.wav`，说话动作由莲心 TTS 状态驱动；音频级口型尚未接入。
- 回退：把 `player` 改回 `cubism` 即可，`model/`、`live2dcubismcore.min.js` 和原播放器文件均未改动。
