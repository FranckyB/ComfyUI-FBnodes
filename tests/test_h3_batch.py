"""Batch dependencies, approvals and prompt restoration, without model weights."""

from pathlib import Path
import runpy
import tempfile
import unittest


root = Path(__file__).resolve().parents[1]
batch = runpy.run_path(str(root / "py" / "h3_batch.py"))
recipe_prompt = runpy.run_path(str(root / "py" / "minimax_upscale.py"))["recipe_prompt"]


class BatchTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.output = Path(directory.name).resolve()
        self.project = batch["project_dir"](self.output, "My edit")
        self.clips = [self.output / (name + ".latent") for name in ("left", "middle", "right")]
        for clip in self.clips:
            clip.touch()

    def test_prompt_is_exact_or_unambiguous(self):
        text = "  <Picture 1>\nA ninja breaks through the wall!  "
        recipe = {"models": {"model_a": {"positive_prompt": text}, "model_b": {"positive_prompt": "other"}}}
        self.assertEqual(recipe_prompt(recipe), text)
        recipe["models"]["model_a"]["positive_prompt"] = " "
        self.assertEqual(recipe_prompt(recipe), "other")
        recipe["prompt"] = text
        with self.assertRaisesRegex(ValueError, "several prompts"):
            recipe_prompt(recipe)
        self.assertEqual(recipe_prompt({}), "")

    def test_keystone_precedes_children_without_reordering_the_cut(self):
        child, parent, key = self.clips
        links = {child: {"keystone": parent}, parent: {"keystone": key}, key: {}}
        takes = {path: {1: path, 2: None} for path in self.clips}
        order = batch["pass_order"]
        self.assertEqual(order(self.clips, 2, links, takes, {}), [key, parent, child])
        self.assertEqual(self.clips, [child, parent, key])
        with self.assertRaisesRegex(ValueError, "Pass 2 of keystone right"):
            order([parent], 2, {parent: links[parent]}, takes, {})
        links[key]["keystone"] = child
        with self.assertRaisesRegex(ValueError, "Circular"):
            order(self.clips, 2, links, takes, {})

    def test_middle_retake_uses_both_same_pass_neighbours_and_original_holds(self):
        left, mid, right = self.clips
        links = {left: {}, mid: {"before": left, "keystone": left}, right: {"before": mid}}
        records = {left: {}, mid: {"keystone": left.name, "before": left.name, "head": 5, "tail": 0},
                   right: {"before": mid.name, "head": 22}}
        takes = {p: {1: str(p) + ".first", 2: str(p) + ".second"} for p in self.clips}
        redo = {mid: {"2": takes[mid][2]}}
        self.assertEqual(batch["pass_order"](self.clips, 2, links, takes, redo), [mid])
        for stage in (1, 2):
            rec, sources = batch["context_for"](mid, stage, self.clips, records, links, takes)
            self.assertEqual((rec["head"], rec["tail"]), (5, 22))
            self.assertEqual(sources, {"keystone": takes[left][stage], "before": takes[left][stage],
                                       "after": takes[right][stage]})
        self.assertEqual(records[mid]["tail"], 0)
        takes[right][2] = None
        rec, sources = batch["context_for"](mid, 2, self.clips, records, links, takes)
        self.assertNotIn("after", sources)
        self.assertEqual(rec["tail"], 0)

    def test_retakes_publish_only_complete_pairs_and_invalidate_only_their_final(self):
        draft = self.clips[0]
        folder = batch["take_folder"](self.project, draft)
        def save(tmp):
            for ext in ("latent", "mp4"):
                (tmp / ("left_Upscale." + ext)).touch()
            return "left_Upscale.latent"
        first = batch["publish"](folder, 1, save)
        final = batch["publish"](first.parent, 2, save)
        def fail(tmp):
            save(tmp)
            raise RuntimeError("Interrupted")
        with self.assertRaises(RuntimeError):
            batch["publish"](folder, 1, fail)
        self.assertEqual(batch["approvals"](self.project, draft), {1: first, 2: final})
        new = batch["publish"](folder, 1, save)
        self.assertTrue(first.exists() and final.exists())
        self.assertEqual(batch["approvals"](self.project, draft), {1: new, 2: None})
        takes = {draft: {1: new}}
        self.assertEqual(batch["pass_order"]([draft], 1, {draft: {}}, takes, {draft: {"1": str(first)}}), [])
        draft.write_bytes(b"replaced draft")
        self.assertEqual(batch["approvals"](self.project, draft), {1: None, 2: None})

    def test_latest_completed_cut_is_independent_per_pass(self):
        import os

        self.project.mkdir(parents=True)
        for version, name in enumerate(("Stitch_Pass1_a", "Stitch_Pass2_b", "Stitch_Pass1_c"), start=1):
            movie = self.project / (name + ".mp4")
            movie.touch()
            os.utime(movie, (version, version))
        (self.project / "unrelated.mp4").touch()
        self.assertEqual(batch["latest_stitches"](self.project), {
            "1": str(self.project / "Stitch_Pass1_c.mp4"), "2": str(self.project / "Stitch_Pass2_b.mp4"),
        })

    def test_invalid_project_and_missing_key(self):
        for invalid in ("..", "a/b", "/tmp", "a\\b", ""):
            with self.assertRaises(ValueError):
                batch["project_dir"](self.output, invalid)
        with self.assertRaisesRegex(ValueError, "keystone"):
            batch["resolve_link"](self.clips[1], {"keystone": "missing.latent"}, "keystone",
                                  self.output, self.clips)

    def test_selection_restores_the_parent_and_survives_review_retries(self):
        draft = self.clips[0]
        folder = batch["take_folder"](self.project, draft)

        def save(tmp):
            for ext in ("latent", "mp4"):
                (tmp / ("left_Upscale." + ext)).touch()
            return "left_Upscale.latent"

        def current():
            return batch["approvals"](self.project, draft)

        history = batch["take_history"]
        publish = batch["publish"]
        first = publish(folder, 1, save, requeued=True)
        self.assertEqual(current(), {1: None, 2: None})
        history(self.project, draft, 1, str(first))
        old = publish(first.parent, 2, save)
        retry = publish(first.parent, 2, save, requeued=True)
        self.assertEqual(current(), {1: first, 2: old})
        new = publish(folder, 1, save)
        final = publish(new.parent, 2, save)
        self.assertEqual(current(), {1: new, 2: final})
        self.assertEqual([(row["first"], row["take"], row["requeued"])
                          for row in history(self.project, draft, 2)],
                         [(2, 1, False), (1, 2, True), (1, 1, False)])
        history(self.project, draft, 2, str(retry))
        self.assertEqual(current(), {1: first, 2: retry})
        history(self.project, draft, 1, str(new))
        self.assertEqual(current(), {1: new, 2: final})
        history(self.project, draft, 1, str(first))
        self.assertEqual(current(), {1: first, 2: retry})
        fresh = publish(first.parent, 2, save)
        self.assertEqual(current(), {1: first, 2: fresh})
        old.with_suffix(".mp4").unlink()
        for path in (old, self.clips[1], first):
            with self.assertRaises(ValueError):
                history(self.project, draft, 2, str(path))
        self.assertEqual(current(), {1: first, 2: fresh})
