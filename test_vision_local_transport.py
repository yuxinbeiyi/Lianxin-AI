import unittest
import tempfile
from pathlib import Path
from unittest.mock import patch, MagicMock
from brain import vision

class TransportTest(unittest.TestCase):
    def check(self, provider):
        with tempfile.TemporaryDirectory() as directory:
            image=Path(directory)/"image.jpg"
            from PIL import Image
            Image.new("RGB",(16,16),"white").save(image)
            with patch.object(vision,"get_siliconflow_config",return_value={"api_key":"cloud"}), patch.object(vision,"_resolve_backend",return_value=("http://localhost/v1","test","key",provider,True,"")), patch.object(vision,"_circuit_blocking_reason",return_value=""), patch.object(vision,"_chat_once",side_effect=RuntimeError("failed")), patch.object(vision,"OpenAI") as client:
                vision.describe_image(str(image),realtime=True)
                self.assertEqual(client.call_count,1)
                return client.call_args.kwargs
    def test_local_direct_no_cloud_fallback(self):
        options=self.check("ollama")
        self.assertFalse(options["http_client"]._trust_env)
        options["http_client"].close()
    def test_cloud_keeps_default_transport(self):
        self.assertNotIn("http_client",self.check("api"))
