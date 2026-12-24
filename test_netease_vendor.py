import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from utils import paths
from brain.mcp.mcp_registry import _expand_external_command


class NeteasePathsTest(unittest.TestCase):
    def test_server_priority_and_manifest(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(paths, "_PROJECT_ROOT", Path(folder)), patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LIANXIN_NETEASE_SERVER_JS", None)
            root = Path(folder)
            vendor = root / "vendor/netease-music-mcp/src/server.js"
            legacy = root / "参考项目/功能/netease-music-mcp-main/src/server.js"
            legacy.parent.mkdir(parents=True)
            legacy.touch()
            self.assertEqual(paths.get_netease_server_js(), legacy)
            vendor.parent.mkdir(parents=True)
            vendor.touch()
            self.assertEqual(paths.get_netease_server_js(), vendor)
            os.environ["LIANXIN_NETEASE_SERVER_JS"] = str(legacy)
            self.assertEqual(paths.get_netease_server_js(), legacy)
            self.assertEqual(_expand_external_command(["node", "{netease_server_js}"])[1], str(legacy))

    def test_new_install_state_goes_to_user_dir(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(paths, "_PROJECT_ROOT", Path(folder)), patch.object(paths, "get_user_data_dir", return_value=Path(folder) / "user"), patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LIANXIN_NETEASE_STATE_FILE", None)
            self.assertEqual(paths.get_netease_state_file(), Path(folder) / "user/netease/.listening-state.json")


if __name__ == "__main__":
    unittest.main()
