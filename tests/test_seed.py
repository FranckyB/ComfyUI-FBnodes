"""Seed outputs the integer it was given. Rolling happens in the browser."""

import importlib.util
import unittest
from pathlib import Path


def load_seed():
    path = Path(__file__).resolve().parents[1] / "nodes" / "seed.py"
    spec = importlib.util.spec_from_file_location("fb_seed", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.SeedPlus


class SeedTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.node = load_seed()

    def test_returns_the_seed_it_was_given(self):
        self.assertEqual(self.node().main(123456, True), (123456,))
        self.assertEqual(self.node().main(7, False), (7,))

    def test_inputs_stay_seed_then_randomize(self):
        required = self.node.INPUT_TYPES()["required"]
        self.assertEqual(list(required), ["seed", "randomize"])
        self.assertEqual(required["seed"][0], "INT")
        self.assertEqual(required["randomize"][0], "BOOLEAN")
        self.assertEqual(self.node.RETURN_TYPES, ("INT",))
        self.assertEqual(self.node.RETURN_NAMES, ("SEED",))
