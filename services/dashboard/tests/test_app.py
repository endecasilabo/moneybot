import unittest

from src import app as dash


class TestApp(unittest.TestCase):
    def test_health(self):
        self.assertEqual(dash.health(), {"ok": True})

    def test_me_strips_iap_prefix(self):
        self.assertEqual(dash.me("accounts.google.com:a@b.com"), {"email": "a@b.com"})
        self.assertEqual(dash.me(None), {"email": ""})


if __name__ == "__main__":
    unittest.main()
