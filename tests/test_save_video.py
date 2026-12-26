"""Save Video+ Auto: saving through ComfyUI's own encoder."""

import ast
import json
import os
from pathlib import Path
import re
import tempfile
from types import SimpleNamespace
import unittest


SOURCE = Path(__file__).resolve().parents[1] / "nodes" / "save_video.py"


class FakeComponents:
    pass


def load_functions():
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    module = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ("_native_target", "_native_metadata", "_temp_preview_path")], type_ignores=[])
    namespace = {"json": json, "os": os, "re": re, "InputImpl": SimpleNamespace(VideoFromComponents=FakeComponents)}
    exec(compile(module, str(SOURCE), "exec"), namespace)
    return namespace


class NativeSaveTests(unittest.TestCase):
    functions = load_functions()

    def test_unencoded_video_gets_crf_16(self):
        self.assertEqual(self.functions["_native_target"](FakeComponents()), ("mp4", 16))

    def test_json_text_is_not_encoded_twice(self):
        metadata = self.functions["_native_metadata"]({"workflow": json.dumps({"nodes": []}), "prompt": {"1": {}}, "note": "plain"})
        self.assertEqual(metadata, {"workflow": {"nodes": []}, "prompt": {"1": {}}, "note": "plain"})


class TempPreviewTests(unittest.TestCase):
    def test_missing_temp_directory_is_created_and_existing_files_are_kept(self):
        with tempfile.TemporaryDirectory() as root:
            temp_dir = Path(root) / "missing" / "temp"
            functions = load_functions()
            functions["folder_paths"] = SimpleNamespace(get_temp_directory=lambda: str(temp_dir))
            for name in ("clip.mp4", "clip_00001.mp4", "clip_00002.mp4"):
                path = Path(functions["_temp_preview_path"]("folder/clip"))
                self.assertEqual(path, temp_dir / name)
                path.write_bytes(b"mock video")
            self.assertEqual(len(list(temp_dir.iterdir())), 3)


if __name__ == "__main__":
    unittest.main()
