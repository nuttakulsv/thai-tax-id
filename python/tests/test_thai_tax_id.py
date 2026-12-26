"""python3 -m unittest discover python/tests   (uses the shared mock server, so it needs Node 24)"""
import json
import re
import subprocess
import sys
import unittest
from dataclasses import asdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
import thai_tax_id as t  # noqa: E402


def camel(value):
    if isinstance(value, dict):
        return {re.sub(r"_(\w)", lambda m: m[1].upper(), k): camel(v) for k, v in value.items()}
    return value


class Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mock = subprocess.Popen(["node", str(ROOT / "test/mock.ts"), "0"], stdout=subprocess.PIPE, text=True)
        cls.o = {"base_url": cls.mock.stdout.readline().replace("Mock: ", "").strip()}

    @classmethod
    def tearDownClass(cls):
        cls.mock.kill()
        cls.mock.wait()
        cls.mock.stdout.close()

    def test_check_digit(self):
        for good in ("0107542000011", "0-1075-42000-01-1", "๐๑๐๗๕๔๒๐๐๐๐๑๑"):
            self.assertTrue(t.is_valid(good), good)
        for bad in ("0107542000012", "010754200001", "", "abc", "0107542000011x"):
            self.assertFalse(t.is_valid(bad), bad)
        with self.assertRaises(t.InvalidTaxId):
            t.lookup("0107542000012", base_url="http://127.0.0.1:1")

    def test_same_answers_as_every_language(self):
        for want in json.loads((ROOT / "test/expected.json").read_text("utf-8")):
            self.assertEqual(camel(asdict(t.lookup(want["taxId"], **self.o))), want)

    def test_unknown_is_not_unregistered(self):
        half = t.lookup("0999999999923", **self.o)
        self.assertIsNone(half.vat)
        self.assertEqual(sorted(half.errors), ["company", "etax"])
        with self.assertRaises(t.Unavailable):
            t.lookup("0999999999915", **self.o)
        with self.assertRaises(t.Unavailable):
            t.vat("0107542000011", base_url="http://127.0.0.1:1")

    def test_single_services(self):
        self.assertEqual(t.vat("0107542000011", 1, **self.o).address.building, "พัฒน์พงศ์")
        self.assertIsNone(t.vat("0107542000011", 99999, **self.o))
        with self.assertRaises(ValueError):
            t.vat("0107542000011", -1, **self.o)
        self.assertEqual([b.address.postcode for b in t.branches("0107536000102", **self.o)], ["10900", "10200", "10500"])
        self.assertEqual(t.branches("0000000000019", **self.o), [])
        self.assertTrue(t.exists("0107542000011", **self.o))
        self.assertFalse(t.exists("0000000000019", **self.o))


if __name__ == "__main__":
    unittest.main()
