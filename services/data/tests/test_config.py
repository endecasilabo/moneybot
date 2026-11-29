from pathlib import Path
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[3]


class TestConfig(unittest.TestCase):
    def test_env_names_are_in_environment(self) -> None:
        config = yaml.safe_load((ROOT / "services/data/config.yml").read_text())
        catalog = yaml.safe_load((ROOT / "environment.yml").read_text())
        prod = catalog["prod"]
        roles = ("project", "dataset", "location", "alpaca_key", "alpaca_secret")
        names = []
        for role in roles:
            value = config["env"][role]
            self.assertTrue(value.startswith("env."))
            names.append(value.removeprefix("env."))
        missing = [name for name in names if name not in prod]
        self.assertEqual(missing, [])
        self.assertEqual(config["env"]["feed"], "sip")
        self.assertEqual(config["env"]["mode"], "live")
        self.assertEqual(config["symbols"], [{"base": ["SPY"]}])
        job = config["jobs"]["hourly_bar"]
        self.assertEqual(job["bars"], "ext_bar")
        self.assertEqual(job["schema"], "schemas.bar")
        self.assertEqual(
            config["runs"]["hourly"]["jobs"]["hourly_bar"]["symbols"], ["symbols.base"]
        )
        schema = (ROOT / "services/data" / config["schemas"]["bar"]).resolve()
        self.assertTrue(schema.is_file())


if __name__ == "__main__":
    unittest.main()
