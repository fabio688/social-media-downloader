import unittest

from app import instagram_needs_h264_conversion


class InstagramVideoCompatibilityTests(unittest.TestCase):
    def test_vp9_progressive_video_needs_conversion(self):
        self.assertTrue(instagram_needs_h264_conversion({"vcodec": "vp09.00.31.08"}))

    def test_h264_video_with_separate_audio_does_not_need_conversion(self):
        info = {
            "requested_formats": [
                {"vcodec": "avc1.64001f"},
                {"vcodec": "none", "acodec": "mp4a.40.2"},
            ]
        }
        self.assertFalse(instagram_needs_h264_conversion(info))


if __name__ == "__main__":
    unittest.main()
