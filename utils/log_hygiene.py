"""第三方库日志治理（debug.log 降噪）。

背景
----
后端的 stdout/stderr 会被 ``utils.bridge_log`` 全量 Tee 到 ``logs/debug.log``，
因此任何第三方库只要以 DEBUG 级别输出，就会把日志刷成几十 MB。

根因不是 litellm 单独的问题，而是几个库在 **import 时** 修改了全局 logging：

* ``wechatauto/logger.py`` 把 root logger 设为 DEBUG，并 ``handlers.clear()``
  后挂了一个 DEBUG 级别的 StreamHandler；
* ``litellm`` 的 verbose logger（名字 ``LiteLLM``）level=NOTSET、
  ``propagate=True``，因此继承 root 的 DEBUG，逐 token delta、完整 curl
  请求体、模型成本表查询失败告警等全部冒泡到 root handler；
* ``brain/agent.py`` 里的 ``os.environ.setdefault("LITELLM_LOG", "ERROR")``
  只在首次 import litellm 时生效，且无法阻止其他库拉高 root。

策略
----
在任何第三方库被 import **之前** 调用 :func:`install`，一次性把全局 logging
钉在可控状态：

1. root logger 固定为 INFO（保留 ERROR/WARNING/INFO，去掉 DEBUG）；
2. 已知噪声库（litellm / openai / httpx / urllib3 / asyncio 等）固定为 WARNING
   或 ERROR，并 ``propagate=False``、移除其 DEBUG handler，使其不再受 root
   或后续 import 影响；
3. 同时设置 ``LITELLM_LOG`` / ``LITELLM_LOCAL_MODEL_COST_MAP`` 环境变量，让
   litellm 内部也不产生逐请求调试输出。

保留的日志（对排障有用）：应用自身 ``bridge_log.log`` 的启动/路由/决策/工具
成败/观察阶段/心跳，以及所有第三方库的 ERROR/WARNING。

调用位置：``api_server.main()`` 的第一行，早于任何业务 import。
"""

from __future__ import annotations

import logging
import os


# 噪声库 -> 目标级别。ERROR 用于几乎只会输出 DEBUG 参数细节的库。
_NOISY_LOGGERS: dict[str, int] = {
    "LiteLLM": logging.ERROR,
    "litellm": logging.ERROR,
    "litellm.proxy": logging.ERROR,
    "openai": logging.WARNING,
    "openai._base_client": logging.WARNING,
    "httpx": logging.WARNING,
    "httpcore": logging.WARNING,
    "urllib3": logging.WARNING,
    "requests": logging.WARNING,
    "asyncio": logging.WARNING,
    "comtypes": logging.WARNING,
    "apscheduler": logging.WARNING,
    "apscheduler.executors.default": logging.WARNING,
    "apscheduler.scheduler": logging.WARNING,
}

# litellm 的其他 logger 名（不同版本可能使用这些名字）。
_LITELLM_PREFIXES = ("LiteLLM", "litellm")

_INSTALLED = False


def install() -> None:
    """一次性钉住全局日志级别。幂等，重复调用无副作用。"""
    global _INSTALLED
    if _INSTALLED:
        return
    _INSTALLED = True

    # 在 litellm 首次 import 前设定，避免其 handler 默认取 DEBUG。
    # 直接赋值而非 setdefault：即便外部按 DEBUG 拉起，也强制收敛。
    os.environ["LITELLM_LOG"] = "ERROR"
    os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

    root = logging.getLogger()
    root.setLevel(logging.INFO)

    # 兜底：若 root 上已有 DEBUG handler（例如 wechatauto 抢先 import），
    # 将其收敛为 INFO；不动 handler 本身，避免破坏第三方库的彩色格式。
    for handler in root.handlers:
        try:
            if handler.level < logging.INFO:
                handler.setLevel(logging.INFO)
        except Exception:
            pass

    for name, level in _NOISY_LOGGERS.items():
        _pin(name, level)


def reinforce() -> None:
    """在关键第三方库 import 之后再次加固。

    ``wechatauto`` 是在 worker 线程里延迟 import 的，它 import 时会重新
    拉高 root 并清空 handler。此函数把噪声库重新钉住，便于在这类 import
    之后调用。当前实现下噪声库 ``propagate=False``，理论上不受影响；
    保留此函数作为防御性钩子。
    """
    if not _INSTALLED:
        install()
        return
    logging.getLogger().setLevel(logging.INFO)
    for name, level in _NOISY_LOGGERS.items():
        _pin(name, level)


def _pin(name: str, level: int) -> None:
    logger = logging.getLogger(name)
    logger.setLevel(level)
    logger.propagate = False
    for handler in logger.handlers:
        try:
            if handler.level < level:
                handler.setLevel(level)
        except Exception:
            pass
    # litellm 会从环境变量读取级别设置 handler；若后续版本重新拉低，
    # 这里保证 effective level 仍不低于目标值。
    if any(name == prefix or name.startswith(prefix + ".") for prefix in _LITELLM_PREFIXES):
        logger.setLevel(level)
