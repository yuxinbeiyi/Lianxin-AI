r"""
AutoStart：莲心AI 开机自启动管理
通过 Windows 注册表 HKCU\...\Run 实现当前用户开机自启。
启动命令运行 start_lianxin.pyw，由它启动后端与新版 Tauri 界面。
"""

import os
import sys
import socket

try:
    import winreg
    _WINREG_AVAILABLE = True
except ImportError:
    _WINREG_AVAILABLE = False

_REG_KEY  = r"Software\Microsoft\Windows\CurrentVersion\Run"
_APP_NAME = "LianxinAI"   # 注册表值名（纯英文，避免编码问题）


# ── 注册表操作 ────────────────────────────────────────────────

def _get_startup_command() -> str:
    """Build the autostart command for the new backend + Tauri UI."""
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    launcher = os.path.join(root, "start_lianxin.pyw")
    if getattr(sys, 'frozen', False):
        # 打包后的后端 exe 目前不含 Tauri 前端；如后续打包整套应用，需要在这里指向新的启动器。
        return f'"{sys.executable}" --autostart'
    python_dir = os.path.dirname(sys.executable)
    pythonw = os.path.join(python_dir, "pythonw.exe")
    if not os.path.exists(pythonw):
        pythonw = sys.executable
    return f'"{pythonw}" "{launcher}"'


def enable_autostart() -> tuple[bool, str]:
    """
    写入注册表开机自启项。
    返回 (成功, 错误信息)，成功时错误信息为空字符串。
    """
    if not _WINREG_AVAILABLE:
        return False, "winreg 模块不可用（非 Windows 系统）"
    try:
        key = winreg.OpenKey(
            winreg.HKEY_CURRENT_USER, _REG_KEY,
            0, winreg.KEY_SET_VALUE
        )
        winreg.SetValueEx(key, _APP_NAME, 0, winreg.REG_SZ, _get_startup_command())
        winreg.CloseKey(key)
        return True, ""
    except Exception as e:
        return False, str(e)


def disable_autostart() -> tuple[bool, str]:
    """
    从注册表删除开机自启项。
    返回 (成功, 错误信息)，成功时错误信息为空字符串。
    """
    if not _WINREG_AVAILABLE:
        return False, "winreg 模块不可用（非 Windows 系统）"
    try:
        key = winreg.OpenKey(
            winreg.HKEY_CURRENT_USER, _REG_KEY,
            0, winreg.KEY_SET_VALUE
        )
        winreg.DeleteValue(key, _APP_NAME)
        winreg.CloseKey(key)
        return True, ""
    except FileNotFoundError:
        return True, ""   # 本来就不存在，视为成功
    except Exception as e:
        return False, str(e)


def is_autostart_enabled() -> bool:
    """检查注册表里是否存在莲心AI开机自启项。"""
    if not _WINREG_AVAILABLE:
        return False
    try:
        key = winreg.OpenKey(
            winreg.HKEY_CURRENT_USER, _REG_KEY,
            0, winreg.KEY_READ
        )
        value, _ = winreg.QueryValueEx(key, _APP_NAME)
        winreg.CloseKey(key)
        return str(value) == _get_startup_command()
    except FileNotFoundError:
        return False
    except Exception:
        return False


# ── 网络连通性检测 ────────────────────────────────────────────

def check_network(timeout: float = 3.0) -> bool:
    """
    检测当前是否有可用的网络连接。
    尝试连接 DNS 服务器（8.8.8.8:53），不依赖具体域名解析。
    """
    try:
        socket.create_connection(("8.8.8.8", 53), timeout=timeout)
        return True
    except OSError:
        return False
