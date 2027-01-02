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

    def test_project_presets_restore_timeline_and_protect_newer_edits(self):
        fields = {"megapixels_1": ("FLOAT", {"min": 0.01, "max": 16}), "review": ("BOOLEAN", {}),
                  "model": (["installed"],), "sharpness": ("INT", {"min": 1, "max": 6})}
        clips = [{"file": str(path), "enabled": i != 1, "source": "output"}
                 for i, path in enumerate(reversed(self.clips))]
        preset = {"version": 1, "clips": clips, "settings": {
            "review": False, "megapixels_1": 0.42, "model": "MiniMax/custom.safetensors", "sharpness": 5}}
        read = lambda: batch["read_project"](self.output, self.project.name, fields)
        def write(create=False, revision=None):
            return batch["save_project"](self.output, self.project.name, fields, preset,
                                         create=create, revision=revision)
        self.assertFalse(read()["exists"])
        self.assertFalse(self.project.parent.exists())
        saved = write(True)
        self.assertEqual(saved, read())
        self.assertEqual(read()["preset"]["clips"], clips)
        marker = self.project / "Stitch_Pass1_Test.mp4"
        marker.write_bytes(b"video")
        with self.assertRaises(FileExistsError):
            write(True)
        preset["settings"]["megapixels_1"] = 0.6
        new = write(revision=saved["revision"])
        self.assertEqual(new, read())
        self.assertNotEqual(saved["revision"], new["revision"])
        with self.assertRaises(FileExistsError):
            write(revision=saved["revision"])
        preset["settings"]["sharpness"] = 9
        with self.assertRaises(ValueError):
            write(revision=new["revision"])
        self.assertEqual(read()["preset"]["settings"]["sharpness"], 5)
        self.assertEqual(marker.read_bytes(), b"video")
        self.assertEqual(batch["list_projects"](self.output), [{"name": self.project.name, "has_preset": True}])

    def test_existing_projects_default_to_workflow_attachment_off(self):
        preset = {"version": 1, "settings": {}, "clips": []}
        saved = batch["save_project"](self.output, "Old", {}, preset, create=True, revision=None)
        fields = {"attach_workflow": ("BOOLEAN", {"default": False})}
        current = batch["read_project"](self.output, "Old", fields)
        self.assertEqual(current["revision"], saved["revision"])
        self.assertIs(current["preset"]["settings"]["attach_workflow"], False)
        current["preset"]["settings"]["attach_workflow"] = True
        batch["save_project"](self.output, "Old", fields, current["preset"], create=False,
                              revision=current["revision"])
        self.assertIs(batch["read_project"](self.output, "Old", fields)["preset"]["settings"]["attach_workflow"], True)

    def test_project_browser_legacy_folders_invalid_files_and_symlinks(self):
        self.project.mkdir(parents=True)
        (self.project / "draft_abc").mkdir()
        (self.project.parent / "link").symlink_to(self.output, target_is_directory=True)
        self.assertEqual(batch["list_projects"](self.output), [{"name": self.project.name, "has_preset": False}])
        write = batch["save_project"]
        preset = {"version": 1, "settings": {}, "clips": []}
        with self.assertRaises(ValueError):
            write(self.output, "link", {}, preset, create=False, revision=None)
        path = self.project / "project.json"
        path.symlink_to(self.clips[0])
        with self.assertRaises(ValueError):
            write(self.output, self.project.name, {}, preset, create=False, revision=None)
        path.unlink()
        path.write_text("{bad")
        with self.assertRaises(ValueError):
            write(self.output, self.project.name, {}, preset, create=False, revision=None)
        self.assertEqual(path.read_text(), "{bad")
        path.unlink()
        data = write(self.output, self.project.name, {}, preset, create=False, revision=None)
        self.assertTrue(data["exists"])
        self.assertEqual(data["preset"], preset)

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

    def test_batch_resolves_insert_dependencies_on_each_pass_without_changing_cut(self):
        key, second, third = self.clips
        insert, destination = self.output / "four.latent", self.output / "five.latent"
        cut = [key, second, third, insert, destination]
        links = {key: {}, second: {"keystone": key, "before": key},
                 third: {"keystone": key, "before": second},
                 insert: {"keystone": key, "before": third, "after": destination}, destination: {}}
        order = batch["pass_order"]
        for stage in (1, 2):
            takes = {p: {1: p, 2: None} for p in cut}
            for p in cut:
                takes[p][stage] = None
            self.assertEqual(order(cut, stage, links, takes, {}), [key, second, third, destination, insert])
            self.assertEqual(cut, [key, second, third, insert, destination])
            for p in cut:
                takes[p][stage] = p
            redo = {p: {str(stage): str(p)} for p in (insert, destination)}
            self.assertEqual(order(cut, stage, links, takes, redo), [destination, insert])
            del redo[destination]
            self.assertEqual(order(cut, stage, links, takes, redo), [insert])

    def test_after_shot_waits_for_its_own_before_even_when_listed_last(self):
        insert, destination, start = self.clips
        links = {insert: {"after": destination}, destination: {"before": start}, start: {}}
        takes = {p: {1: None} for p in self.clips}
        self.assertEqual(batch["pass_order"](self.clips, 1, links, takes, {}), [start, destination, insert])

    def test_reciprocal_holds_keep_before_direction_and_respect_keystone(self):
        left, right, key = self.clips
        links = {left: {"keystone": key, "after": right}, right: {"before": left}, key: {}}
        takes = {p: {1: None} for p in self.clips}
        self.assertEqual(batch["pass_order"]([right, left, key], 1, links, takes, {}), [key, left, right])

    def test_reciprocal_holds_do_not_release_an_unrelated_dependents_hold(self):
        insert, left, right = self.clips
        links = {insert: {"after": left}, left: {"after": right}, right: {"before": left}}
        takes = {p: {1: None} for p in self.clips}
        self.assertEqual(batch["pass_order"](self.clips, 1, links, takes, {}), [left, insert, right])

    def test_middle_retake_uses_both_same_pass_neighbours_and_original_holds(self):
        left, mid, right = self.clips
        links = {left: {}, mid: {"before": left, "keystone": left}, right: {"before": mid}}
        records = {left: {}, mid: {"keystone": left.name, "before": left.name, "head": 5, "tail": 0},
                   right: {"before": mid.name, "head": 22, "head_redraw": "Last 17"}}
        takes = {p: {1: str(p) + ".first", 2: str(p) + ".second"} for p in self.clips}
        redo = {mid: {"2": takes[mid][2]}}
        self.assertEqual(batch["pass_order"](self.clips, 2, links, takes, redo), [mid])
        for stage in (1, 2):
            rec, sources = batch["context_for"](mid, stage, self.clips, records, links, takes, redo)
            self.assertEqual((rec["head"], rec["tail"], rec["tail_redraw"]), (5, 22, "Last 17"))
            self.assertEqual(sources, {"keystone": takes[left][stage], "before": takes[left][stage],
                                       "after": takes[right][stage]})
        self.assertEqual(records[mid]["tail"], 0)
        takes[right][2] = None
        rec, sources = batch["context_for"](mid, 2, self.clips, records, links, takes, redo)
        self.assertNotIn("after", sources)
        self.assertEqual(rec["tail"], 0)

    def test_following_retake_releases_tail_until_new_take_is_approved(self):
        left, mid, right = self.clips
        links = {left: {}, mid: {"before": left, "keystone": left}, right: {"before": mid}}
        records = {left: {}, mid: {"before": left.name, "keystone": left.name, "head": 22},
                   right: {"before": mid.name, "head": 22, "head_redraw": "Last 17"}}
        takes = {p: {1: p.with_suffix(".first"), 2: p.with_suffix(".second")} for p in self.clips}
        redo = {p: {"2": str(takes[p][2])} for p in (mid, right)}
        self.assertEqual(batch["pass_order"](self.clips, 2, links, takes, redo), [mid, right])

        def context(path, stage):
            return batch["context_for"](path, stage, self.clips, records, links, takes, redo)

        # A Pass 2 retake does not invalidate Pass 1.
        self.assertEqual(context(mid, 1)[1]["after"], takes[right][1])
        record, sources = context(mid, 2)
        self.assertEqual(sources, {"before": takes[left][2], "keystone": takes[left][2]})
        self.assertNotIn("after", record)
        self.assertNotIn("tail_redraw", record)
        self.assertEqual(record["tail"], 0)
        takes[mid][2] = self.output / "new_middle.latent"
        self.assertEqual(context(right, 2)[1]["before"], takes[mid][2])
        takes[right][2] = self.output / "new_right.latent"
        self.assertEqual(context(mid, 2)[1]["after"], takes[right][2])

    def test_explicit_after_retake_removes_draft_hold_without_changing_original_links(self):
        left, mid, right = self.clips
        links = {left: {}, mid: {"before": left, "after": right}, right: {}}
        records = {left: {}, mid: {"before": left.name, "after": right.name, "head": 5, "tail": 22,
                                   "folders": {"before": "one", "after": "two"}}, right: {}}
        takes = {p: {1: p} for p in self.clips}
        redo = {right: {"1": str(right)}}
        record, sources = batch["context_for"](mid, 1, self.clips, records, links, takes, redo)
        self.assertEqual(sources, {"before": left})
        self.assertEqual(record, {"before": left.name, "head": 5, "tail": 0, "folders": {"before": "one"}})
        self.assertEqual(records[mid]["folders"]["after"], "two")
        self.assertEqual(links[mid]["after"], right)
        # The insert points at the standalone shot, never the reverse.
        record, sources = batch["context_for"](right, 1, self.clips, records, links, takes, redo)
        self.assertEqual((record, sources), ({}, {}))

    def test_insert_uses_standalone_opening_without_overwriting_it_on_either_pass(self):
        left, mid, right = self.clips
        links = {left: {}, mid: {"before": left, "after": right}, right: {}}
        records = {left: {}, mid: {"before": left.name, "after": right.name, "head": 22,
                                   "tail": 22, "tail_redraw": "First 17"}, right: {}}
        takes = {p: {1: p.with_suffix(".first"), 2: p.with_suffix(".second")} for p in self.clips}
        for stage in (1, 2):
            redo = {mid: {str(stage): str(takes[mid][stage])}}
            for marks in ({}, redo):
                result = batch["context_for"](right, stage, self.clips, records, links, takes, marks)
                self.assertEqual(result, ({}, {}))
            takes[right][stage] = None
            self.assertEqual(batch["pass_order"](self.clips, stage, links, takes, redo), [right, mid])
            takes[right][stage] = right.with_suffix(f".new{stage}")
            rec, sources = batch["context_for"](mid, stage, self.clips, records, links, takes, redo)
            self.assertEqual(sources, {"before": takes[left][stage], "after": takes[right][stage]})
            self.assertEqual((rec["tail"], rec["tail_redraw"]), (22, "First 17"))

    def test_before_retake_releases_only_the_marked_pass_and_preserves_keystone(self):
        left, mid, right = self.clips
        links = {left: {}, mid: {"keystone": left, "before": left, "after": right}, right: {}}
        records = {left: {}, mid: {"before": left.name, "head": 22, "head_redraw": "Last 17",
                                   "keystone": left.name, "after": right.name, "tail": 5,
                                   "folders": {"before": "one", "keystone": "one"}}, right: {}}
        takes = {p: {1: p.with_suffix(".first"), 2: p.with_suffix(".second")} for p in self.clips}
        redo = {left: {"1": str(takes[left][1])}}
        def context(stage):
            return batch["context_for"](mid, stage, self.clips, records, links, takes, redo)
        rec, sources = context(1)
        self.assertEqual(sources, {"keystone": takes[left][1], "after": takes[right][1]})
        self.assertEqual(rec["head"], 0)
        self.assertNotIn("before", rec)
        self.assertNotIn("head_redraw", rec)
        self.assertEqual(rec["folders"], {"keystone": "one"})
        self.assertEqual(context(2)[1]["before"], takes[left][2])
        takes[left][1] = left.with_suffix(".new")
        self.assertEqual(context(1)[1]["before"], takes[left][1])
        self.assertEqual(records[mid]["folders"]["before"], "one")

    def test_missing_after_warns_and_releases_draft_hold(self):
        left, mid, right = self.clips
        records = {left: {}, mid: {"after": right.name, "tail": 22, "tail_redraw": "First 17"}, right: {}}
        takes = {p: {1: None} for p in self.clips}
        for link, reason in ((None, "not found"), (right, "no approved Pass 1")):
            links = {left: {}, mid: {"after": link}, right: {}}
            warnings = []
            result = batch["context_for"](mid, 1, self.clips, records, links, takes, {}, warn=warnings.append)
            self.assertEqual(result, ({"tail": 0}, {}))
            self.assertEqual(len(warnings), 1)
            self.assertIn(reason, warnings[0])
            self.assertIn(right.name, warnings[0])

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
