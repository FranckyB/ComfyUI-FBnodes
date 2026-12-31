import runpy
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call, patch


class FreeMemoryTests(unittest.TestCase):
    def setUp(self):
        self.actions = Mock()
        comfy = SimpleNamespace(model_management=self.actions)
        source = Path(__file__).resolve().parents[1] / "nodes" / "free_memory.py"
        with patch.dict(sys.modules, {"comfy": comfy, "gc": self.actions}):
            self.node = runpy.run_path(str(source))["FreeMemory"]()

    def test_any_value_passes_through_after_cleanup(self):
        self.assertEqual(self.node.INPUT_TYPES()["required"]["value"][0], "*")
        self.assertEqual(self.node.RETURN_TYPES, ("*",))
        value = {"samples": object()}
        self.assertIs(self.node.free_memory(value)[0], value)
        self.assertEqual(self.actions.mock_calls, [
            call.unload_all_models(), call.collect(), call.soft_empty_cache(),
        ])

    def test_failed_cleanup_preserves_the_wire_and_remaining_steps(self):
        self.actions.unload_all_models.side_effect = RuntimeError("unavailable")
        self.actions.soft_empty_cache.side_effect = RuntimeError("no device")
        with self.assertLogs(level="WARNING") as logs:
            self.assertEqual(self.node.free_memory(None), (None,))
        self.actions.collect.assert_called_once_with()
        self.assertEqual(len(logs.records), 2)
