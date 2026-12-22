import unittest
from unittest.mock import patch
from brain.request_tool_policy import camera_access_requested
from brain.tools import set_cross_session_context, capture_from_camera, look_at_camera

class CameraConsentTest(unittest.TestCase):
    def test_request(self):
        self.assertTrue(camera_access_requested('呃啊，我不是让你截屏，是看看屏幕前的我'))
    def test_denial(self):
        for tool in (capture_from_camera, look_at_camera):
            set_cross_session_context(0, None, request_text='不要使用摄像头', camera_authorized=True)
            with self.assertRaises(PermissionError):
                tool()
    def test_shared_authorization(self):
        for tool in (capture_from_camera, look_at_camera):
            set_cross_session_context(0, None, request_text='再试试', camera_authorized=True)
            with patch('brain.observation.capture_live_camera_frame', return_value=('', '')) as capture:
                tool()
                capture.assert_called_once_with(authorized=True)
