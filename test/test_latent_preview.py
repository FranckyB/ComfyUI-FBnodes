"""Dependency-free preview routing tests; decoder execution is tested separately."""

import ast
import functools
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch


SOURCE = Path(__file__).resolve().parents[1] / 'py' / 'latent_preview.py'


class LatentPreviewTests(unittest.TestCase):
    def setUp(self):
        tree = ast.parse(SOURCE.read_text())
        names = {'TAESD_INJECTIONS', '_FORMAT_TO_INJECTION', '_VIDEO_RATE', 'RATES_TABLE',
                 '_register_krea2_preview_format', 'WrappedPreviewer',
                 'slice_audio_latent', 'review_wants_clip', '_preview_vae_path',
                 '_nested_audio', 'hook',
                 'playback_rate', 'preview_is_video', 'channel_on', 'review_clip_due', '_LIVE_KEYS',
                 'preview_rates', 'round_preview_fps', 'frame_picks', '_even_picks',
                 '_vhs_safe_previewer', '_FrameTaesd', '_FrameTaesdPreviewer'}
        selected = [node for node in tree.body if
                    isinstance(node, (ast.ClassDef, ast.FunctionDef)) and node.name in names
                    or isinstance(node, ast.Assign) and any(
                        isinstance(target, ast.Name) and target.id in names
                        for target in node.targets)]
        self.env = {'_latent_preview_module': SimpleNamespace(LatentPreviewer=object)}
        exec(compile(ast.Module(body=selected, type_ignores=[]), str(SOURCE), 'exec'), self.env)
        self.comfy = ModuleType('comfy')
        self.supported_models = ModuleType('comfy.supported_models')
        self.cli_args = ModuleType('comfy.cli_args')
        self.cli_args.LatentPreviewMethod = SimpleNamespace(TAESD='taesd', Auto='auto')
        self.cli_args.args = SimpleNamespace(preview_method='auto')
        self.comfy.supported_models = self.supported_models
        self.comfy.cli_args = self.cli_args
        modules = patch.dict(sys.modules, {
            'comfy': self.comfy,
            'comfy.supported_models': self.supported_models,
            'comfy.cli_args': self.cli_args,
        })
        modules.start()
        self.addCleanup(modules.stop)
        self.decoder = Mock()
        self.env['_load_custom_taesd'] = Mock(return_value=self.decoder)
        self.previewer = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
        self.previewer._inject_enabled = True
        self.previewer._injection_file = None

    def test_krea2_registration_preserves_wan_and_is_idempotent(self):
        class Wan21:
            def __init__(self):
                self.taesd_decoder_name = 'lighttaew2_1'

        self.supported_models.Krea2 = type('Krea2', (), {'latent_format': Wan21})
        self.supported_models.Wan = type('Wan', (), {'latent_format': Wan21})
        register = self.env['_register_krea2_preview_format']
        register()
        registered = self.supported_models.Krea2.latent_format
        self.assertTrue(issubclass(registered, Wan21))
        self.assertEqual(self.env['_FORMAT_TO_INJECTION'][registered.__name__], 'krea2')
        self.assertIs(self.supported_models.Wan.latent_format, Wan21)
        self.assertEqual(registered().taesd_decoder_name, 'lighttaew2_1')
        self.assertNotIn('Wan21', self.env['_FORMAT_TO_INJECTION'])
        register()
        self.assertIs(self.supported_models.Krea2.latent_format, registered)

    def test_older_comfy_without_krea2(self):
        self.env['_register_krea2_preview_format']()
        self.assertFalse(hasattr(self.supported_models, 'Krea2'))

    def test_default_and_custom_krea2_filenames(self):
        for filename, expected in [
            (None, 'TAE_Krea2_AcademiaSD.safetensors'),
            ('  ', 'TAE_Krea2_AcademiaSD.safetensors'),
            ('  custom/krea2.safetensors  ', 'custom/krea2.safetensors'),
        ]:
            with self.subTest(filename=filename):
                self.previewer._injection_file = filename
                result = self.previewer._load_override_decoder('Krea2PreviewFormat')
                self.assertIs(result, self.decoder)
                self.env['_load_custom_taesd'].assert_called_with(expected)

    def test_disabled_injection_and_non_taesd_preview_methods(self):
        self.previewer._inject_enabled = False
        self.assertIsNone(self.previewer._load_override_decoder('Krea2PreviewFormat'))
        self.previewer._inject_enabled = True
        for method in ('latent2rgb', 'none'):
            self.cli_args.args.preview_method = method
            self.assertIsNone(self.previewer._load_override_decoder('Krea2PreviewFormat'))
        self.env['_load_custom_taesd'].assert_not_called()

    def test_audio_latent_slice_keeps_the_leading_window(self):
        class _Latent:
            def __init__(self, shape):
                self.shape = shape
                self.ndim = len(shape)

            def __getitem__(self, item):
                return ("slice", item)

        h3 = _Latent((1, 32, 2, 10))
        self.assertEqual(self.env['slice_audio_latent'](h3, 0.5), ("slice", (Ellipsis, slice(None, 5))))
        ltx = _Latent((1, 8, 20, 16))
        self.assertEqual(
            self.env['slice_audio_latent'](ltx, 0.5),
            ("slice", (slice(None), slice(None), slice(None, 10))),
        )
        self.assertIs(self.env['slice_audio_latent'](h3, 1), h3)

    def test_nested_audio_matches_comfy_stream_container(self):
        video, audio = object(), object()
        extract = self.env['_nested_audio']
        self.assertIs(extract(SimpleNamespace(is_nested=True, tensors=[video, audio])), audio)
        self.assertIs(extract(SimpleNamespace(is_nested=True, unbind=lambda: (video, audio))), audio)
        self.assertIsNone(extract(SimpleNamespace(is_nested=True, tensors=[video])))
        self.assertIsNone(extract(video))

    def test_audio_vae_unavailable_at_first_step_is_retried_without_log_spam(self):
        previewer = self.previewer
        previewer._audio_enabled = True
        previewer._audio_dead = False
        previewer._audio_waiting = False
        previewer._audio_latent = object()
        previewer._audio_vae_name = "audio.safetensors"
        # Once the VAE arrives, reaching model sampling lookup proves decode
        # was retried rather than blocked by a permanent unavailable flag.
        previewer._model_patcher = Mock()
        previewer._model_patcher.get_model_object.side_effect = RuntimeError("decode reached")
        self.env['find_workflow_vae'] = Mock(side_effect=[None, None, object()])
        with patch("builtins.print") as log:
            self.assertIsNone(previewer._decode_preview_audio(0.5))
            self.assertFalse(previewer._audio_dead)
            self.assertIsNone(previewer._decode_preview_audio(0.5))
            self.assertEqual(log.call_count, 1)
            self.assertIsNone(previewer._decode_preview_audio(0.5))
            previewer._model_patcher.get_model_object.assert_called_once_with("model_sampling")
            self.assertFalse(previewer._audio_waiting)
            self.assertTrue(previewer._audio_dead)
        self.assertEqual(self.env['find_workflow_vae'].call_count, 3)

    def test_callback_keeps_its_own_previewer_after_another_sampler_is_prepared(self):
        tree = ast.parse(SOURCE.read_text())
        hook = next(node for node in ast.walk(tree)
                    if isinstance(node, ast.FunctionDef) and node.name == 'prepare_callback')
        first = self.previewer
        second = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
        for owner in (first, second):
            owner._model_patcher = None
            owner._audio_latent = None
            owner._preview_step = 0
            owner._preview_total = 0
        models = [object(), object()]
        owners = iter((first, second))
        received = []

        def original(model, steps, x0_output_dict=None):
            owner = next(owners)
            self.env['_active_previewer'] = owner

            def callback(step, x0, x, total_steps):
                received.append((owner._model_patcher, owner._audio_latent, owner._preview_step, owner._preview_total))

            return callback

        self.env.update(functools=functools, _original_prepare_callback=original)
        self.env['_latent_preview_module'].prepare_callback = original
        exec(compile(ast.Module(body=[hook], type_ignores=[]), str(SOURCE), 'exec'), self.env)
        callback_a = self.env['prepare_callback'](models[0], 4)
        callback_b = self.env['prepare_callback'](models[1], 8)
        audio_a, audio_b = object(), object()
        callback_a(1, SimpleNamespace(is_nested=True, tensors=[object(), audio_a]), None, 4)
        callback_b(2, SimpleNamespace(is_nested=True, tensors=[object(), audio_b]), None, 8)
        self.assertEqual(received, [(models[0], audio_a, 1, 4), (models[1], audio_b, 2, 8)])
        self.env['_active_previewer'] = None
        callback_a(3, object(), None, 4)
        self.assertEqual(received[-1], (models[0], None, 3, 4))

    def test_review_toggle_prefers_the_live_menu_value(self):
        wants = self.env['review_wants_clip']
        self.assertTrue(wants({"review_use_preview": True}, False))
        self.assertFalse(wants({"review_use_preview": False}, True))
        self.assertTrue(wants({}, True))
        self.assertFalse(wants({}, False))

    def test_preview_rate_rounds_to_what_the_model_can_play(self):
        rates = self.env['preview_rates']
        nearest = self.env['round_preview_fps']
        self.assertEqual(rates('MiniMaxH3AV'), [6, 12, 24])
        self.assertEqual(rates('Wan21'), [4, 8, 16])
        self.assertEqual(rates('LTXV'), [3, 6, 12, 24])
        self.assertEqual(nearest('MiniMaxH3AV', 8), 6)
        self.assertEqual(nearest('MiniMaxH3AV', 10), 12)
        self.assertEqual(nearest('MiniMaxH3AV', 18), 12)
        self.assertEqual(nearest('MiniMaxH3AV', 30), 24)
        self.assertEqual(nearest('Wan22', 12), 8)
        self.assertEqual(nearest('Wan22', 24), 16)
        picks, fps = self.env['frame_picks'](120, 5, 'MiniMaxH3AV', 24)
        self.assertEqual(fps, 24)
        self.assertEqual(len(picks), 120)
        picks, fps = self.env['frame_picks'](120, 5, 'MiniMaxH3AV', 10)
        self.assertEqual(fps, 12)
        self.assertEqual(len(picks), 60)
        picks, fps = self.env['frame_picks'](30, 5, 'MiniMaxH3AV', 24)
        self.assertEqual(fps, 6)
        self.assertEqual(len(picks), 30)
        picks, fps = self.env['frame_picks'](90, 5, 'MiniMaxH3AV', 24)
        self.assertEqual(fps, 24)
        self.assertEqual(len(picks), 90)

    def test_playback_rate_matches_the_audio_duration(self):
        from fractions import Fraction
        rate = self.env['playback_rate'](24, 8, 32000, 160000)
        self.assertEqual(rate, Fraction(24 * 32000, 160000).limit_denominator(10000))
        self.assertAlmostEqual(24 / float(rate), 160000 / 32000, places=4)
        silent = self.env['playback_rate'](30, 6, 0, 0)
        self.assertAlmostEqual(float(silent), 6.0, places=4)

    def test_preview_vae_path_checks_approx_then_vae(self):
        files = {
            'vae_approx': ['packed/taeh3.safetensors'],
            'vae': ['Klein9/Turbo/other.safetensors', 'LTX/Turbo/taeltx2_3.safetensors'],
        }

        class Folders:
            @staticmethod
            def get_filename_list(folder):
                return list(files[folder])

            @staticmethod
            def get_full_path(folder, name):
                return f'{folder}/{name}'

        folder_paths = ModuleType('folder_paths')
        folder_paths.get_filename_list = Folders.get_filename_list
        folder_paths.get_full_path = Folders.get_full_path
        with patch.dict(sys.modules, {'folder_paths': folder_paths}):
            resolve = self.env['_preview_vae_path']
            self.assertEqual(resolve('taeh3'), 'vae_approx/packed/taeh3.safetensors')
            self.assertEqual(resolve('Klein9/Turbo/other.safetensors'), 'vae/Klein9/Turbo/other.safetensors')
            self.assertEqual(resolve('taeltx2_3'), 'vae/LTX/Turbo/taeltx2_3.safetensors')
            self.assertIsNone(resolve('missing'))

    def test_picture_and_sound_switches_default_on(self):
        on = self.env['channel_on']
        self.assertTrue(on(None))
        self.assertTrue(on(True))
        self.assertFalse(on(False))
        self.assertFalse(on(0))
        keys = self.env['_LIVE_KEYS']
        self.assertIn('preview_video', keys)
        self.assertIn('preview_audio', keys)

    def test_review_clip_is_written_on_the_last_step(self):
        due = self.env['review_clip_due']
        self.assertFalse(due(False, 9, 10))
        self.assertFalse(due(True, 0, 10))
        self.assertFalse(due(True, None, 10))
        self.assertTrue(due(True, 9, 10))
        self.assertTrue(due(True, 0, 1))

    def test_still_models_are_not_played_as_video(self):
        is_video = self.env['preview_is_video']
        self.assertFalse(is_video('Krea2PreviewFormat'))
        self.assertFalse(is_video('SDXL'))
        self.assertTrue(is_video('LTXV'))
        self.assertTrue(is_video('MiniMaxH3Video'))
        self.assertTrue(is_video('Wan21'))

    def test_missing_decoder_and_wan_do_not_use_krea2(self):
        self.assertIsNone(self.previewer._load_override_decoder('Wan21'))
        self.env['_load_custom_taesd'].assert_not_called()
        self.env['_load_custom_taesd'].return_value = None
        self.assertIsNone(self.previewer._load_override_decoder('Krea2PreviewFormat'))


    def test_vhs_video_previewer_keeps_core_methods(self):
        # Core's sampler callback calls decode_latent_to_preview_image on whatever
        # get_previewer returned; the VHS stand-in must still answer it.
        previewer = SimpleNamespace(
            taesd=SimpleNamespace(latent_dim=3),
            decode_latent_to_preview_image=lambda fmt, x0: ("image", fmt),
            decode_latent_to_preview=lambda x0: "picture",
        )
        safe = self.env['_vhs_safe_previewer'](previewer)
        self.assertEqual(safe.decode_latent_to_preview_image("JPEG", None), ("image", "JPEG"))
        self.assertEqual(safe.decode_latent_to_preview(None), "picture")
        self.assertIsInstance(safe.taesd, self.env['_FrameTaesd'])

if __name__ == '__main__':
    unittest.main()