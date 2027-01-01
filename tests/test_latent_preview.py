"""Dependency-free preview routing tests; decoder execution is tested separately."""

import ast
import asyncio
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
import functools
import hashlib
import io
import math
import os
from pathlib import Path
import runpy
import sys
import weakref
from types import ModuleType, SimpleNamespace
from threading import Lock
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

try:
    import torch as _torch
except ModuleNotFoundError as error:
    if error.name != "torch":
        raise
    _torch = None


SOURCE = Path(__file__).resolve().parents[1] / 'py' / 'latent_preview.py'
UPSCALE = runpy.run_path(str(SOURCE.with_name("minimax_upscale.py")))


class LatentPreviewTests(unittest.TestCase):
    def setUp(self):
        tree = ast.parse(SOURCE.read_text())
        names = {'TAESD_INJECTIONS', '_FORMAT_TO_INJECTION', '_VIDEO_RATE', 'RATES_TABLE',
                 '_register_image_preview_formats', 'WrappedPreviewer',
                 'slice_audio_latent', 'review_wants_clip', '_preview_vae_path',
                 '_nested_audio', 'hook',
                 'playback_rate', 'preview_is_video', 'channel_on', 'review_clip_due', '_LIVE_KEYS',
                 'preview_rates', 'round_preview_fps', 'frame_picks', '_even_picks', 'preview_window',
                 '_vhs_safe_previewer', '_FrameTaesd', '_FrameTaesdPreviewer',
                 '_ensure_preview_vae', '_FlatTAEDecoder', '_Flux2TAEDecoder', '_TAEHVDecoder',
                 '_note_prompt', 'update_live_settings', '_shrink_spatial', '_num', '_write_preview_clip',
                 '_register_routes', '_workflow_audio_vae', '_latent_aspect_ratio', '_starting_latent', '_starting_audio', '_sampling_of', '_refining', '_preview_client_revision'}
        selected = [node for node in tree.body if
                    isinstance(node, (ast.ClassDef, ast.FunctionDef)) and node.name in names
                    or isinstance(node, ast.Assign) and any(
                        isinstance(target, ast.Name) and target.id in names
                        for target in node.targets)]
        self.env = {'_latent_preview_module': SimpleNamespace(LatentPreviewer=object), 'math': math, 'os': os,
                    'refinement_soundtrack': UPSCALE['refinement_soundtrack'],
                    'weakref': weakref, '_audio_cache': None, '_live_settings': {}}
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
        self.env['_load_flux2_taesd'] = Mock(return_value=self.decoder)
        self.ensure_preview_vae = self.env['_ensure_preview_vae']
        self.env['_ensure_preview_vae'] = Mock()
        self.previewer = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
        self.previewer._inject_enabled = True
        self.previewer._injection_file = None

    def test_krea2_registration_preserves_wan_and_is_idempotent(self):
        class Wan21:
            def __init__(self):
                self.taesd_decoder_name = 'lighttaew2_1'

        self.supported_models.Krea2 = type('Krea2', (), {'latent_format': Wan21})
        self.supported_models.Wan = type('Wan', (), {'latent_format': Wan21})
        register = self.env['_register_image_preview_formats']
        register()
        registered = self.supported_models.Krea2.latent_format
        self.assertTrue(issubclass(registered, Wan21))
        self.assertEqual(self.env['_FORMAT_TO_INJECTION'][registered.__name__], 'krea2')
        self.assertIs(self.supported_models.Wan.latent_format, Wan21)
        self.assertEqual(registered().taesd_decoder_name, 'lighttaew2_1')
        self.assertNotIn('Wan21', self.env['_FORMAT_TO_INJECTION'])
        register()
        self.assertIs(self.supported_models.Krea2.latent_format, registered)

    def test_minimax_image_uses_still_previews_with_the_h3_decoder(self):
        class MiniMaxH3Video:
            pass

        image = type('MiniMaxH3Image', (), {'latent_format': MiniMaxH3Video})
        self.supported_models.MiniMaxH3Image = image
        self.env['_register_image_preview_formats']()
        registered = image.latent_format
        self.assertTrue(issubclass(registered, MiniMaxH3Video))
        self.assertEqual(self.env['_FORMAT_TO_INJECTION'][registered.__name__], 'minimax')
        self.assertFalse(self.env['preview_is_video'](registered.__name__))
        for name in ('MiniMaxH3Video', 'MiniMaxH3AV'):
            self.assertTrue(self.env['preview_is_video'](name))
        self.env['_register_image_preview_formats']()
        self.assertIs(image.latent_format, registered)

    def test_older_comfy_without_krea2(self):
        self.env['_register_image_preview_formats']()

    def test_preview_status_reports_startup_default_not_the_running_ui_override(self):
        handlers = {}
        def route(path):
            def register(handler):
                handlers[path] = handler
                return handler
            return register
        server = ModuleType("server")
        server.PromptServer = SimpleNamespace(instance=SimpleNamespace(routes=SimpleNamespace(get=route, post=route)))
        aiohttp = ModuleType("aiohttp")
        aiohttp.web = SimpleNamespace(json_response=lambda data: data)
        self.cli_args.args.preview_method = SimpleNamespace(value="latent2rgb")
        self.env['_latent_preview_module'].default_preview_method = SimpleNamespace(value="auto")
        self.env['_routes_ready'] = False
        with patch.dict(sys.modules, {"server": server, "aiohttp": aiohttp}):
            self.env['_register_routes']()
            status = asyncio.run(handlers["/fbnodes/latent-preview/status"](None))
            self.assertEqual(status, {"preview_method": "auto"})
            del self.env['_latent_preview_module'].default_preview_method
            status = asyncio.run(handlers["/fbnodes/latent-preview/status"](None))
            self.assertEqual(status, {"preview_method": "latent2rgb"})
        self.assertFalse(hasattr(self.supported_models, 'Krea2'))

    def test_moss_registration_preserves_flux2_and_is_idempotent(self):
        class Flux2:
            taesd_decoder_name = 'taef2_decoder'

        self.supported_models.MOSSImage = type('MOSSImage', (), {'latent_format': Flux2})
        self.supported_models.Flux2 = type('Flux2Model', (), {'latent_format': Flux2})
        register = self.env['_register_image_preview_formats']
        register()
        registered = self.supported_models.MOSSImage.latent_format
        self.assertTrue(issubclass(registered, Flux2))
        self.assertEqual(self.env['_FORMAT_TO_INJECTION'][registered.__name__], 'moss')
        self.assertIs(self.supported_models.Flux2.latent_format, Flux2)
        self.assertEqual(registered().taesd_decoder_name, 'taef2_decoder')
        self.assertFalse(self.env['preview_is_video'](registered.__name__))
        register()
        self.assertIs(self.supported_models.MOSSImage.latent_format, registered)

    def test_older_comfy_without_moss(self):
        self.env['_register_image_preview_formats']()
        self.assertFalse(hasattr(self.supported_models, 'MOSSImage'))

    def test_moss_uses_flux2_loader_and_respects_custom_and_disabled_choices(self):
        self.assertIs(self.previewer._load_override_decoder('MOSSImagePreviewFormat'), self.decoder)
        self.env['_load_flux2_taesd'].assert_called_once_with('taef2.safetensors')
        self.env['_load_custom_taesd'].assert_not_called()
        self.previewer._injection_file = 'other/taef2_decoder.pth'
        self.previewer._load_override_decoder('MOSSImagePreviewFormat')
        self.env['_load_flux2_taesd'].assert_called_with('other/taef2_decoder.pth')
        self.env['_ensure_preview_vae'].reset_mock()
        self.previewer._inject_enabled = False
        self.assertIsNone(self.previewer._load_override_decoder('MOSSImagePreviewFormat'))
        self.env['_ensure_preview_vae'].assert_not_called()

    def test_flux2_checkpoint_normalization_reuses_core_packed_decoder(self):
        taesd_module = ModuleType('comfy.taesd.taesd')
        model = Mock()
        taesd_module.DecoderFlux2 = Mock(return_value=model)
        self.env['_vae_device_dtype'] = lambda device, dtype: (device, dtype)
        self.env['_place_model'] = lambda model, device, dtype: model
        weight, bias, pool = object(), object(), object()
        expected = {'1.weight': weight, '1.bias': bias, '3.pool.0.weight': pool}
        full = {
            'encoder.layers.0.weight': object(),
            'decoder.layers.0.weight': weight,
            'decoder.layers.0.bias': bias,
            'decoder.layers.2.pool.0.weight': pool,
        }
        prefixed = {'taesd_decoder.' + key: value for key, value in expected.items()}
        with patch.dict(sys.modules, {'comfy.taesd.taesd': taesd_module}):
            for checkpoint in (full, expected, prefixed):
                with self.subTest(checkpoint=checkpoint):
                    decoder = self.env['_Flux2TAEDecoder'](checkpoint, device='cpu', dtype='float32')
                    model.load_state_dict.assert_called_with(expected)
                    self.assertIs(decoder.model, model)
                    self.assertEqual(decoder.latent_channels, 128)
                    self.assertEqual(decoder.upscale_ratio, 16)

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
        self.env['_ensure_preview_vae'].assert_not_called()

    def test_image_steps_decode_entire_batch_without_resolution_or_rate_limits(self):
        for name in ('Krea2PreviewFormat', 'MOSSImagePreviewFormat', 'MiniMaxH3ImagePreviewFormat', 'SDXL'):
            for rgb, paused in ((False, False), (False, True), (True, False), (True, True)):
                with self.subTest(name=name, rgb=rgb, paused=paused):
                    owner = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
                    owner.model_name = name
                    owner._apply_live = Mock(return_value=True)
                    owner._paused, owner._muted = paused, False
                    owner._show_video = False
                    owner._show_images = True
                    owner._play_audio = True
                    owner._review_use = False
                    owner._review_needs = False
                    owner.max_res = 128
                    owner._process_taesd_batch = Mock(return_value=['full-size'] * 3)
                    owner._process_latent2rgb_batch = Mock(return_value=['full-size'] * 3)
                    owner._emit_stills = Mock()
                    owner._announce_video_idle = Mock()
                    owner._opt = Mock(side_effect=AssertionError("images must not read fps"))
                    if rgb:
                        owner.latent_rgb_factors = object()
                    latent = Mock(ndim=4)
                    latent.__getitem__ = Mock()
                    latent.size.return_value = 3
                    latent.detach.return_value.clone.return_value = latent
                    self.env['_note_prompt'] = Mock()
                    self.env['torch'] = SimpleNamespace(no_grad=nullcontext)
                    for _ in range(2):
                        owner.decode_latent_to_preview_image('JPEG', latent)
                    decoder = owner._process_latent2rgb_batch if rgb else owner._process_taesd_batch
                    self.assertEqual(decoder.call_count, 2)
                    decoder.assert_called_with(latent, limit=False)
                    self.assertEqual(owner._emit_stills.call_count, 2)
                    owner._announce_video_idle.assert_not_called()
                    latent.__getitem__.assert_not_called()

    def test_disabling_images_does_not_disable_video_or_enable_image_audio(self):
        self.env['_note_prompt'] = Mock()
        self.env['torch'] = SimpleNamespace(no_grad=nullcontext)
        for model in ('Krea2PreviewFormat', 'MOSSImagePreviewFormat', 'MiniMaxH3ImagePreviewFormat', 'SDXL'):
            owner = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
            owner.model_name = model
            owner._apply_live = Mock(return_value=True)
            owner._paused = owner._muted = False
            owner._show_images = False
            owner._show_video = True
            owner._play_audio = True
            owner._review_use = False
            owner._review_needs = False
            owner._process_taesd_batch = Mock()
            owner._decode_preview_audio = Mock()
            latent = Mock(ndim=4)
            self.assertIsNone(owner.decode_latent_to_preview_image('JPEG', latent))
            owner._process_taesd_batch.assert_not_called()
            owner._decode_preview_audio.assert_not_called()
            latent.size.assert_not_called()

    def test_video_still_limits_the_window_and_resolution(self):
        owner = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
        owner.model_name = 'Wan21'
        owner._show_images = False
        owner._apply_live = Mock(return_value=True)
        owner._paused = owner._muted = False
        owner._show_video = True
        owner._play_audio = False
        owner._review_use = False
        owner._review_needs = False
        owner.max_seconds = 0.5
        owner.rate = 4
        owner._process_taesd_batch = Mock(return_value=(['video'], 4))
        owner._emit_jpegs = Mock()
        owner._announce_video_idle = Mock()
        latent = Mock(ndim=4)
        latent.size.return_value = 10
        window = Mock()
        window.detach.return_value.clone.return_value = window
        latent.__getitem__ = Mock(return_value=window)
        self.env['_note_prompt'] = Mock()
        self.env['torch'] = SimpleNamespace(no_grad=nullcontext)
        owner.decode_latent_to_preview_image('JPEG', latent)
        latent.__getitem__.assert_called_once_with(slice(None, 2))
        owner._process_taesd_batch.assert_called_once_with(window, window_seconds=0.5)
        owner._emit_jpegs.assert_called_once_with(['video'], 4)

    def test_video_placeholder_is_announced_before_first_decode(self):
        owner = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
        owner.model_name = 'Wan21'
        owner._apply_live = Mock(return_value=True)
        owner._paused = owner._muted = False
        owner._show_video, owner._play_audio = True, False
        owner._review_use = owner._review_needs = False
        owner.max_seconds, owner.rate = 1, 4
        events = []
        owner.server = SimpleNamespace(last_node_id="1", client_id="client",
                                       send_sync=Mock(side_effect=lambda *args: events.append("placeholder")))
        owner._process_taesd_batch = Mock(side_effect=lambda *args, **kwargs: (events.append("decode") or ['video'], 4))
        owner._emit_jpegs = Mock()
        latent = Mock(ndim=4, shape=(2, 4, 16, 16))
        latent.size.return_value = 2
        latent.__getitem__ = Mock(return_value=latent)
        latent.detach.return_value.clone.return_value = latent
        self.env['_note_prompt'] = Mock()
        self.env['torch'] = SimpleNamespace(no_grad=nullcontext)
        owner.decode_latent_to_preview_image('JPEG', latent)
        owner.decode_latent_to_preview_image('JPEG', latent)
        self.assertEqual(events, ["placeholder", "decode", "decode"])

    def test_audio_family_reports_changes_only_to_the_sampling_client(self):
        for model, family in (("MiniMaxH3AV", "minimax"), ("LTXAV", "ltx"), ("Wan21", None)):
            owner = self.env["WrappedPreviewer"].__new__(self.env["WrappedPreviewer"])
            owner.server = SimpleNamespace(client_id="client", send_sync=Mock())
            owner.model_name = model
            owner._queued = {"preview_video": False, "preview_audio": True}
            owner.max_seconds, owner.max_res = 5, 512
            owner._audio_vae_name = ""
            owner.announce_initial_latent(object())
            owner.server.send_sync.assert_not_called()
            owner.announce_initial_latent(SimpleNamespace(is_nested=True, unbind=lambda: (object(), object())))
            owner._audio_latent = object()
            owner._apply_live()
            owner._apply_live()
            if family:
                owner.server.send_sync.assert_called_once_with(
                    "fbnodes_preview_audio_family", {"family": family, "active_vae": ""}, "client")
                key = "ltx_audio_vae" if family == "ltx" else "audio_vae"
                self.env["update_live_settings"]({key: "audio.safetensors", "muted": False})
                owner._apply_live()
                owner._apply_live()
                self.assertEqual(owner.server.send_sync.call_count, 2)
                self.assertEqual(owner.server.send_sync.call_args.args[1]["active_vae"], "audio.safetensors")
                self.env["update_live_settings"]({"muted": True})
                owner._apply_live()
                self.assertEqual(owner.server.send_sync.call_args.args[1]["active_vae"], "")
            else:
                owner.server.send_sync.assert_not_called()

    def test_audio_vae_mismatch_is_reported_once_and_clears_when_loaded(self):
        name = "minimax_h3_audio_vae_fp32.safetensors"
        mt = "MiniMax/minimax_h3_audio_vae_mt_fp32.safetensors"
        prompt = {
            "1": {"class_type": "VAELoader", "inputs": {"vae_name": mt}},
            "2": {"class_type": "VAELoader", "inputs": {"vae_name": "minimax_h3_video_vae.safetensors"}},
            "3": {"class_type": "LTXVAudioVAELoader", "inputs": {"ckpt_name": "ltx.safetensors"}},
        }
        expected = self.env["_workflow_audio_vae"]
        self.assertEqual(expected(prompt, "minimax"), mt)
        self.assertEqual(expected(prompt, "ltx"), "ltx.safetensors")
        prompt["4"] = {"class_type": "VAELoader", "inputs": {"vae_name": name}}
        self.assertEqual(expected(prompt, "minimax"), "")
        owner = self.previewer
        owner.server = SimpleNamespace(client_id="client", send_sync=Mock())
        owner.model_name = "MiniMaxH3AV"
        owner._audio_vae_name = name
        owner._workflow_audio_vae = mt
        owner._play_audio = owner._audio_enabled = True
        owner._muted = owner._paused = owner._audio_waiting = False
        owner._audio_latent = object()
        self.env["find_workflow_vae"] = Mock(side_effect=[None, None, object()])
        with patch("builtins.print"):
            owner._decode_preview_audio(1)
            owner._decode_preview_audio(1)
            owner.server.send_sync.assert_called_once_with(
                "fbnodes_preview_audio_family",
                {"family": "minimax", "active_vae": name, "unavailable": True, "workflow_vae": mt},
                "client")
            owner._audio_vae_name = mt
            owner._model_patcher = Mock()
            owner._model_patcher.get_model_object.side_effect = RuntimeError("unrelated decode failure")
            owner._decode_preview_audio(1)
            self.assertEqual(owner.server.send_sync.call_args.args[1],
                             {"family": "minimax", "active_vae": mt, "workflow_vae": mt})

    def test_initial_latent_announces_video_ratio_without_decoding(self):
        owner = self.previewer
        owner.model_name = 'Wan21'
        owner._apply_live = Mock(return_value=True)
        owner._show_video, owner._play_audio = True, False
        owner._paused, owner._muted = True, True
        owner.server = SimpleNamespace(last_node_id="1", client_id="client", send_sync=Mock())
        latent = SimpleNamespace(shape=(1, 16, 8, 64, 128))
        owner.announce_initial_latent(SimpleNamespace(is_nested=True, unbind=lambda: (latent, object())))
        owner.server.send_sync.assert_called_once_with(
            "PM_latentpreview_clip", {"id": "1", "picture": True, "placeholder": True, "aspect_ratio": 2}, "client")
        self.assertTrue(owner._video_started)
        owner.model_name = 'Krea2PreviewFormat'
        owner.announce_initial_latent(latent)
        self.assertEqual(owner.server.send_sync.call_count, 1)

    def test_initial_latent_shows_the_starting_noise_instead_of_a_black_placeholder(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual latent tensors")
        self.env.update(torch=_torch, math=math)
        owner = self.previewer
        owner.model_name, owner.max_seconds, owner.rate = 'Wan21', 1, 4
        owner._apply_live = Mock(return_value=True)
        owner._show_video, owner._play_audio, owner._audio_enabled = True, True, True
        owner._paused = owner._muted = False
        owner.server = SimpleNamespace(last_node_id="1", client_id="client", send_sync=Mock())
        decoded = []
        def decode(fmt, start):
            decoded.append((start, owner._starting, owner._audio_latent, owner._start_audio_fraction))
            owner.first_preview = False
        owner.decode_latent_to_preview_image = decode
        class CONST:
            sigma_max = 1.0
            audio_scale = 4.0
            def noise_scaling(self, sigma, noise, latent_image, max_denoise=False):
                return sigma.reshape(-1, 1, 1, 1, 1) * noise + (1 - sigma.reshape(-1, 1, 1, 1, 1)) * latent_image
        patcher = SimpleNamespace(get_model_object=lambda name: CONST(), model=None, load_device="cpu")
        latent = _torch.zeros(1, 16, 8, 4, 6)
        noise = _torch.randn(1, 16, 8, 4, 6)
        owner._audio_latent = None
        owner.announce_initial_latent(latent, noise, _torch.tensor([1.0, 0.5, 0.0]), patcher)
        owner.server.send_sync.assert_not_called()
        start, starting, audio, fraction = decoded[0]
        self.assertTrue(starting)
        self.assertIsNone(audio)
        self.assertEqual(fraction, 0.5)
        self.assertFalse(owner._starting)
        self.assertTrue(owner._video_started)
        # One second of Wan at four latents per second; the rest of the clip is never touched.
        self.assertTrue(_torch.equal(start, noise[:, :, :4]))

        # A refine pass hears its kept soundtrack at the scale the sampler's callback uses.
        sound = _torch.ones(1, 8, 10, 16)
        nested = lambda video, extra: SimpleNamespace(is_nested=True, unbind=lambda: (video, extra))
        owner._audio_latent = None
        owner.announce_initial_latent(nested(latent + 1, sound), nested(noise, _torch.randn_like(sound)),
                                      _torch.tensor([0.9, 0.0]), patcher)
        self.assertTrue(_torch.equal(decoded[-1][2], sound * 4))
        self.assertIs(owner._model_patcher, patcher)
        # Generating from scratch keeps the start silent unless the audio is masked as kept.
        for mask, expected in ((_torch.ones(1, 8, 10, 16), None), (_torch.zeros(1, 8, 10, 16), sound * 4)):
            owner._audio_latent = None
            owner.announce_initial_latent(nested(latent, sound), nested(noise, sound), _torch.tensor([1.0, 0.0]),
                                          patcher, nested(_torch.ones(1, 1, 8, 4, 6), mask))
            self.assertEqual(decoded[-1][2] is None, expected is None)

        owner.decode_latent_to_preview_image = Mock()
        owner._jpeg_loop = owner._video_idle = False
        owner.announce_initial_latent(latent, noise, _torch.tensor([1.0, 0.0]), patcher)
        owner.server.send_sync.assert_called_once_with(
            "PM_latentpreview_clip", {"id": "1", "picture": True, "placeholder": True, "aspect_ratio": 1.5}, "client")

    def test_starting_latent_matches_sampler_partial_denoise_and_kept_frames(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual latent tensors")
        self.env.update(torch=_torch, math=math)
        start_of = self.env['_starting_latent']
        class CONST:
            sigma_max = 1.0
            def noise_scaling(self, sigma, noise, latent_image, max_denoise=False):
                return sigma.reshape(-1, 1, 1, 1, 1) * noise + (1 - sigma.reshape(-1, 1, 1, 1, 1)) * latent_image
        model = SimpleNamespace(process_latent_in=lambda x: x * 2)
        flow = SimpleNamespace(get_model_object=lambda name: CONST(), model=model, load_device="cpu")
        latent = _torch.ones(1, 2, 3, 2, 2)
        noise = _torch.full((1, 2, 3, 2, 2), 4.0)
        # An upscale pass shows its input, not the sigma-shifted noise it really starts from.
        start = start_of(latent, noise, _torch.tensor([0.97, 0.0]), flow, None, 3)
        self.assertTrue(_torch.equal(start, _torch.full_like(start, 2.0)))
        start = start_of(_torch.zeros(1, 2, 3, 2, 2), noise, _torch.tensor([0.5, 0.0]), flow, None, 3)
        self.assertTrue(_torch.allclose(start, _torch.full_like(start, 2.0)))
        mask = _torch.ones(1, 1, 3, 2, 2)
        mask[:, :, 0] = 0
        start = start_of(latent, noise, _torch.tensor([1.0, 0.0]), flow, mask, 2)
        self.assertEqual(tuple(start.shape), (1, 2, 2, 2, 2))
        self.assertTrue(_torch.equal(start[:, :, 0], _torch.full((1, 2, 2, 2), 2.0)))
        self.assertTrue(_torch.equal(start[:, :, 1], _torch.full((1, 2, 2, 2), 4.0)))
        # A non-flow sampler starts at sigma_max; show it at the model's input scale instead.
        eps = SimpleNamespace(get_model_object=lambda name: object(), model=model, load_device="cpu")
        start = start_of(_torch.zeros(1, 2, 1, 2, 2), noise[:, :, :1], _torch.tensor([14.6, 0.0]), eps, None, 1)
        self.assertTrue(_torch.allclose(start, noise[:, :, :1] * 14.6 / math.sqrt(14.6 ** 2 + 1)))
        self.assertIsNone(start_of(latent, noise, _torch.tensor([]), flow, None, 1))

    def test_guider_starts_only_the_callback_owned_preview_before_sampling(self):
        tree = ast.parse(SOURCE.read_text())
        hook = next(node for node in ast.walk(tree)
                    if isinstance(node, ast.FunctionDef) and node.name == 'guider_sample')
        events = []
        original = lambda *args: events.append(("sample", args[2])) or "result"
        guider = type('Guider', (), {'sample': original, 'model_patcher': 'patcher'})
        self.env.update(functools=functools, comfy=SimpleNamespace(samplers=SimpleNamespace(CFGGuider=guider)))
        exec(compile(ast.Module(body=[hook], type_ignores=[]), str(SOURCE), 'exec'), self.env)
        callback = Mock()
        callback._fb_preview_start = lambda latent, *rest: events.append(("preview", latent, rest))
        latent = object()
        self.assertEqual(guider().sample('noise', latent, None, 'sigmas', 'mask', callback=callback), "result")
        self.assertEqual(events, [("preview", latent, ('noise', 'sigmas', 'patcher', 'mask')), ("sample", latent)])
        events.clear()
        callback._fb_preview_start = Mock(side_effect=RuntimeError("decoder missing"))
        self.assertEqual(guider().sample('noise', latent, None, 'sigmas', callback=callback), "result")
        self.assertEqual(events, [("sample", latent)])
        events.clear()
        guider().sample(None, latent, None, None)
        self.assertEqual(events, [("sample", latent)])

    def test_minimax_ten_seconds_uses_72_latents_not_60_and_matching_audio(self):
        owner = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
        owner.model_name = 'MiniMaxH3AV'
        owner._apply_live = Mock(return_value=True)
        owner._paused = owner._muted = False
        owner._show_video = True
        owner._play_audio = True
        owner._review_use = False
        owner._review_needs = False
        owner.max_seconds = 10
        owner.rate = 6
        owner._process_taesd_batch = Mock(return_value=(['video'], 6))
        owner._decode_preview_audio = Mock(return_value=None)
        owner._emit_jpegs = Mock()
        owner._announce_video_idle = Mock()
        latent = Mock(ndim=4)
        latent.size.return_value = 107  # 362 decoded frames at 24 fps.
        window = Mock()
        window.detach.return_value.clone.return_value = window
        latent.__getitem__ = Mock(return_value=window)
        self.env['_note_prompt'] = Mock()
        self.env['torch'] = SimpleNamespace(no_grad=nullcontext)
        owner.decode_latent_to_preview_image('JPEG', latent)
        latent.__getitem__.assert_called_once_with(slice(None, 72))
        owner._process_taesd_batch.assert_called_once_with(window, window_seconds=10)
        owner._decode_preview_audio.assert_called_once_with(240 / 362)

    def test_preview_windows_follow_model_time_and_cap_at_clip_length(self):
        window = self.env['preview_window']
        for model in ('MiniMaxH3Video', 'MiniMaxH3AV'):
            for seconds, expected in ((1, 12), (5, 37), (8, 57), (10, 72)):
                with self.subTest(model=model, seconds=seconds):
                    count, duration, fraction = window(model, 107, seconds, 6)
                    self.assertEqual(count, expected)
                    self.assertEqual(duration, seconds)
                    self.assertAlmostEqual(fraction, seconds * 24 / 362)
            self.assertEqual(window(model, 37, 10, 6), (37, 124 / 24, 1))
            self.assertEqual(window(model, 1, 10, 6), (1, 1 / 24, 1))
        for model in ('Wan21', 'LTXV'):
            rate = self.env['RATES_TABLE'][model]
            self.assertEqual(window(model, rate * 15, 10, rate), (rate * 10, 10, 2 / 3))
            self.assertEqual(window(model, rate * 5, 10, rate), (rate * 5, 5, 1))

    def test_pause_and_mute_skip_preview_work_but_preserve_required_review(self):
        self.env['_note_prompt'] = Mock()
        self.env['torch'] = SimpleNamespace(no_grad=nullcontext)
        for paused, muted, review in ((True, False, False), (True, True, True), (False, True, False)):
            with self.subTest(paused=paused, muted=muted, review=review):
                owner = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
                owner.model_name = 'Wan21'
                owner._apply_live = Mock(return_value=True)
                owner._show_video = True
                owner._play_audio = True
                owner._paused, owner._muted = paused, muted
                owner._review_use = False
                owner._review_needs = review
                owner.max_seconds, owner.rate = 5, 4
                owner._process_taesd_batch = Mock(return_value=(['frame'], 4))
                owner._decode_preview_audio = Mock()
                owner._emit_jpegs = Mock()
                owner._save_full_review = Mock()
                owner.server = SimpleNamespace(last_node_id="1", client_id="client", send_sync=Mock())
                latent = Mock(ndim=4)
                latent.size.return_value = 20
                latent.__getitem__ = Mock(return_value=latent)
                latent.detach.return_value.clone.return_value = latent
                owner.decode_latent_to_preview_image('JPEG', latent)
                owner._decode_preview_audio.assert_not_called()
                if paused:
                    owner.server.send_sync.assert_called_once_with(
                        "PM_latentpreview_clip", {"id": "1", "picture": True, "placeholder": True}, "client")
                    owner._process_taesd_batch.assert_not_called()
                    owner._emit_jpegs.assert_not_called()
                else:
                    owner._process_taesd_batch.assert_called_once()
                    owner._emit_jpegs.assert_called_once()
                if review:
                    owner._save_full_review.assert_called_once_with(latent, 20)
                else:
                    owner._save_full_review.assert_not_called()

    def test_live_user_pause_applies_to_every_sampler_and_max_survives(self):
        owner = self.previewer
        owner._queued = {}
        owner.max_seconds, owner.max_res, owner.rate = 5, 512, 4
        owner._audio_name = Mock(return_value="")
        owner._audio_vae_name = ""
        owner.server = SimpleNamespace(last_node_id="1:2")
        owner._lowmem_preview_res = 512
        owner._temporal_oom_res = 768
        self.env['update_live_settings']({'paused': True, 'muted': True, 'max_res': 0})
        owner._apply_live()
        self.assertTrue(owner._paused)
        self.assertTrue(owner._muted)
        self.assertEqual(owner.max_res, 0)
        self.assertIsNone(owner._lowmem_preview_res)
        self.assertIsNone(owner._temporal_oom_res)
        # A menu post must not discard the independently posted transport state.
        self.env['update_live_settings']({'seconds': 10})
        owner._apply_live()
        self.assertTrue(owner._paused)
        owner.server.last_node_id = "3"
        owner._apply_live()
        self.assertTrue(owner._paused)
        self.assertTrue(owner._muted)
        self.env['update_live_settings']({'paused': False, 'muted': False})
        owner._apply_live()
        self.assertFalse(owner._paused)
        self.assertFalse(owner._muted)
        owner._jpeg_loop = owner._video_started = owner._video_idle = owner._audio_idle = True
        self.env['update_live_settings']({'seconds': 5})
        owner._apply_live()
        self.assertTrue(owner._jpeg_loop)
        self.env['update_live_settings']({'client_ready': True})
        owner._apply_live()
        self.assertFalse(owner._jpeg_loop)
        self.assertFalse(owner._video_started)
        self.assertFalse(owner._video_idle)
        self.assertFalse(owner._audio_idle)

    def test_paused_sampler_announces_a_clickable_placeholder_once_without_reading_latents(self):
        owner = self.previewer
        owner.model_name = 'Wan21'
        owner._apply_live = Mock(return_value=True)
        owner._show_video = True
        owner._play_audio = True
        owner._paused = owner._muted = True
        owner._review_use = owner._review_needs = False
        owner.server = SimpleNamespace(last_node_id="1:2", client_id="client", send_sync=Mock())
        self.env['_note_prompt'] = Mock()
        for _ in range(2):
            owner.decode_latent_to_preview_image("JPEG", object())
        owner.server.send_sync.assert_called_once_with(
            "PM_latentpreview_clip", {"id": "1:2", "picture": True, "placeholder": True}, "client")
        owner.server.send_sync.reset_mock()
        owner._show_video = False
        owner._audio_enabled = True
        owner._audio_idle = False
        for _ in range(2):
            owner.decode_latent_to_preview_image("JPEG", object())
        owner.server.send_sync.assert_called_once_with(
            "PM_latentpreview_clip", {"id": "1:2", "picture": False}, "client")
        owner._show_video = True
        owner.server.send_sync.reset_mock()
        latent = SimpleNamespace(shape=(1, 4, 3, 64, 128))
        for _ in range(2):
            owner.decode_latent_to_preview_image("JPEG", latent)
        owner.server.send_sync.assert_called_once_with(
            "PM_latentpreview_clip", {"id": "1:2", "picture": True, "placeholder": True, "aspect_ratio": 2}, "client")
        latent.shape = (1, 4, 3, 64, 32)
        owner.decode_latent_to_preview_image("JPEG", latent)
        self.assertEqual(owner.server.send_sync.call_count, 2)
        self.assertEqual(owner.server.send_sync.call_args.args[1]["aspect_ratio"], 0.5)
        owner._show_video = False
        owner.server.send_sync.reset_mock()
        for _ in range(2):
            owner.decode_latent_to_preview_image("JPEG", latent)
        owner.server.send_sync.assert_called_once_with(
            "PM_latentpreview_clip", {"id": "1:2", "picture": False, "aspect_ratio": 0.5}, "client")

    def test_new_prompt_discards_audio_cache_but_sampler_handoffs_reuse_it(self):
        self.env.update(_clip_prompt='run1', _audio_cache={'audio': object()},
                        _last_clip=object(), _review_full_clip=object())
        self.env['_current_prompt_id'] = Mock(return_value='run1')
        cached = self.env['_audio_cache']
        self.env['_note_prompt']()
        self.assertIs(self.env['_audio_cache'], cached)
        self.env['_current_prompt_id'].return_value = 'run2'
        self.env['_note_prompt']()
        self.assertIsNone(self.env['_audio_cache'])
        self.assertIsNone(self.env['_last_clip'])

    @unittest.skipIf(_torch is None, "Requires audio tensors")
    def test_h3_refinement_reuses_locked_soundtrack_only_during_its_sampler(self):
        owner = self.previewer
        owner.model_name = "MiniMaxH3AV"
        owner._audio_enabled = True
        owner._audio_vae_name = "different.safetensors"
        owner._audio_latent = None
        wave = _torch.linspace(-0.5, 0.5, 40).view(1, 2, 20)
        sound = {"waveform": wave, "sample_rate": 48000}
        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            with UPSCALE["preview_soundtrack"](sound):
                clip, rate = owner._decode_preview_audio(0.5)
                self.assertEqual(rate, 48000)
                self.assertTrue(_torch.equal(_torch.from_numpy(clip), wave[0, :, :10]))
                owner._audio_latent = _torch.zeros(1, 32, 2, 20)
                full, _ = owner._decode_preview_audio(1)
                self.assertTrue(_torch.equal(_torch.from_numpy(full), wave[0]))
                owner._audio_enabled = False
                self.assertIsNone(owner._decode_preview_audio(1))
                raise RuntimeError("interrupted")
        self.assertIsNone(UPSCALE["refinement_soundtrack"](1))

    @unittest.skipIf(_torch is None, "Requires audio tensors")
    def test_audio_decode_recovers_next_step_without_reselecting_vae(self):
        self.env['torch'] = _torch
        management = ModuleType('comfy.model_management')
        management.load_models_gpu = Mock(side_effect=[RuntimeError("temporary failure"), None])
        vae = Mock(device='cpu', vae_dtype=_torch.float32, audio_sample_rate_output=32000)
        vae.first_stage_model.decode.return_value = _torch.ones(1, 2, 80)
        vae.process_output = lambda wave: wave
        self.env['find_workflow_vae'] = Mock(return_value=vae)
        owner = self.previewer
        owner.model_name = "MiniMaxH3AV"
        owner._model_patcher = None
        owner._audio_enabled = True
        owner._audio_vae_name = 'audio.safetensors'
        owner._audio_latent = _torch.ones(1, 32, 2, 20)
        with patch.dict(sys.modules, {'comfy.model_management': management}), patch("builtins.print") as log:
            self.assertIsNone(owner._decode_preview_audio(0.5))
            wave, rate = owner._decode_preview_audio(0.5)
            self.assertEqual(rate, 32000)
            self.assertTrue(wave.any())
            self.assertEqual(log.call_count, 1)

    def test_audio_cache_compares_unscaled_contents_and_invalidates_vae_and_window(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise real audio tensors")
        torch = _torch
        self.env['torch'] = torch
        management = ModuleType('comfy.model_management')
        management.load_models_gpu = Mock()
        class Vae:
            pass
        vae = Vae()
        vae.patcher, vae.vae_dtype, vae.device = object(), torch.float32, 'cpu'
        vae.memory_used_decode = Mock(return_value=1)
        vae.first_stage_model = SimpleNamespace(decode=Mock(return_value=torch.zeros(1, 1, 80)),
                                               output_sample_rate=32000)
        vae.process_output = lambda wave: wave
        self.env['find_workflow_vae'] = Mock(return_value=vae)
        raw = torch.zeros(2, 32, 2, 20)
        def owner(name='MiniMaxH3AV', scale=1.0):
            previewer = self.env['WrappedPreviewer'].__new__(self.env['WrappedPreviewer'])
            previewer.model_name = name
            previewer._audio_enabled = True
            previewer._audio_vae_name = 'audio.safetensors'
            previewer._audio_latent = raw.clone()
            previewer._model_patcher = SimpleNamespace(get_model_object=lambda key: SimpleNamespace(audio_scale=scale))
            return previewer
        with patch.dict(sys.modules, {'comfy.model_management': management}):
            first = owner()
            audio = first._decode_preview_audio(0.5)
            self.assertIsNotNone(audio)
            vae.memory_used_decode.assert_called_once_with((1, 32, 2, 10), torch.float32)
            for _ in range(3):
                self.assertIs(owner('MiniMaxH3Video')._decode_preview_audio(0.5), audio)
            vae.first_stage_model.decode.assert_called_once()
            management.load_models_gpu.assert_called_once()
            self.assertEqual(self.env['_audio_cache']['latent'].device.type, 'cpu')
            first._audio_latent[1].fill_(10)  # Ignored batch item must not invalidate.
            self.assertIs(first._decode_preview_audio(0.5), audio)
            first._audio_latent[0, 0, 0, 0] = 1
            self.assertIsNot(first._decode_preview_audio(0.5), audio)
            self.assertEqual(vae.first_stage_model.decode.call_count, 2)
            owner(scale=2)._decode_preview_audio(0.5)
            self.assertEqual(vae.first_stage_model.decode.call_count, 3)
            owner(scale=2)._decode_preview_audio(1)
            self.assertEqual(vae.first_stage_model.decode.call_count, 4)
            other = Vae()
            other.__dict__.update(vae.__dict__)
            self.env['find_workflow_vae'].return_value = other
            owner(scale=2)._decode_preview_audio(1)
            self.assertEqual(vae.first_stage_model.decode.call_count, 5)
            self.env['_audio_cache'] = None
            owner(scale=2)._decode_preview_audio(1)
            self.assertEqual(vae.first_stage_model.decode.call_count, 6)
            # The next stage carries the same sound at its own shift's scale, after a rescale round trip.
            raw.normal_()
            cached = owner(scale=2)._decode_preview_audio(1)
            self.assertEqual(vae.first_stage_model.decode.call_count, 7)
            raw.mul_(3 / 2).add_(1e-7)
            self.assertIs(owner(scale=3)._decode_preview_audio(1), cached)
            self.assertEqual(vae.first_stage_model.decode.call_count, 7)

    def test_max_bypasses_both_latent_and_picture_downscaling(self):
        self.previewer.max_res = 0
        picture = SimpleNamespace(width=1536, height=1024)
        self.assertIs(self.previewer._resize_preview(picture), picture)
        latent = object()
        self.assertIs(self.env['_shrink_spatial'](latent, 16, 0), latent)

    def test_resolution_choices_reduce_real_decode_shapes_and_max_keeps_full_size(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual decode dimensions")
        torch = _torch
        from PIL import Image
        self.env.update(torch=torch, F=torch.nn.functional, Image=Image)
        latent = torch.zeros(2, 4, 96, 160)
        owner = self.previewer
        owner.model_name = 'Wan21'
        owner.is_video_taesd = True
        decoded_shapes = []
        def decode(samples, full, select=None):
            decoded_shapes.append(tuple(samples.shape))
            return torch.zeros(2, samples.shape[-2] * 8, samples.shape[-1] * 8, 3)
        owner.taesd = SimpleNamespace(upscale_ratio=8, decode_video=decode)
        for cap in (256, 512, 1024, 0):
            owner.max_res = cap
            images = owner._process_taesd_batch(latent)
            self.assertEqual(len(images), 2)
            if cap:
                self.assertEqual(max(images[0].size), cap)
                self.assertEqual(max(decoded_shapes[-1][-2:]) * 8, min(1280, int(round(cap * 1.5))))
            else:
                self.assertEqual(images[0].size, (1280, 768))
                self.assertEqual(decoded_shapes[-1], (1, 4, 2, 96, 160))
        owner.max_res = 512
        images = owner._process_taesd_batch(latent, limit=False)
        self.assertEqual(images[0].size, (1280, 768))
        images = owner._process_taesd_batch(latent[:, :, :16, :32])
        self.assertEqual(images[0].size, (256, 128))
        self.assertEqual(decoded_shapes[-1], (1, 4, 2, 16, 32))

    def test_larger_preview_decode_oom_falls_back_to_display_budget_without_repeating_larger_attempt(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual decoder tensors")
        from PIL import Image
        self.env.update(torch=_torch, F=_torch.nn.functional, Image=Image)
        owner = self.previewer
        owner.model_name, owner.max_res, owner.is_video_taesd = 'Wan21', 512, True
        owner._opt = Mock(return_value=8)
        decoded_sizes = []
        per_frame_sizes = []
        fail_all = False
        def decode(samples, full, select=None):
            decoded_sizes.append(samples.shape[-1] * 16)
            if samples.shape[-1] * 16 > 512 or fail_all:
                raise _torch.OutOfMemoryError("simulated decode budget limit")
            return _torch.zeros(2, samples.shape[-2] * 16, samples.shape[-1] * 16, 3)
        def frame(samples):
            per_frame_sizes.append(samples.shape[-1] * 16)
            return _torch.zeros(1, 3, samples.shape[-2] * 16, samples.shape[-1] * 16)
        owner.taesd = SimpleNamespace(upscale_ratio=16, decode_video=decode, decode=frame)
        latent = _torch.zeros(2, 4, 48, 80)
        for _ in range(3):
            frames, rate = owner._process_taesd_batch(latent, window_seconds=1)
            self.assertEqual(len(frames), 2)
            self.assertEqual(rate, 2)
            self.assertEqual(max(frames[0].size), 512)
        self.assertEqual(decoded_sizes, [768, 512, 512])
        self.assertEqual(per_frame_sizes, [512, 512])
        fail_all = True
        for _ in range(2):
            frames, rate = owner._process_taesd_batch(latent, window_seconds=1)
            self.assertEqual(len(frames), 2)
        self.assertEqual(decoded_sizes, [768, 512, 512, 512])
        self.assertEqual(owner._lowmem_preview_res, 512)

    def test_larger_per_frame_decode_oom_retries_and_remembers_display_budget(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual decoder tensors")
        from PIL import Image
        self.env.update(torch=_torch, F=_torch.nn.functional, Image=Image)
        owner = self.previewer
        owner.model_name, owner.max_res, owner.is_video_taesd = 'Wan21', 512, True
        owner._opt = Mock(return_value=8)
        decoded_sizes = []
        def decode(samples):
            decoded_sizes.append(samples.shape[-1] * 16)
            if samples.shape[-1] * 16 > 512:
                raise _torch.OutOfMemoryError("simulated frame budget limit")
            return _torch.zeros(1, 3, samples.shape[-2] * 16, samples.shape[-1] * 16)
        owner.taesd = SimpleNamespace(upscale_ratio=16, decode=decode)
        for _ in range(2):
            frames, rate = owner._process_taesd_batch(_torch.zeros(2, 4, 48, 80), window_seconds=1)
            self.assertEqual(len(frames), 2)
            self.assertEqual(max(frames[0].size), 512)
        self.assertEqual(decoded_sizes, [768, 512, 512, 512, 512])

    def test_temporal_oom_fallback_keeps_rgb_and_retries_only_after_resolution_changes(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual decoder tensors")
        from PIL import Image
        self.env.update(torch=_torch, F=_torch.nn.functional, Image=Image)
        owner = self.previewer
        owner.model_name, owner.max_res, owner.is_video_taesd = 'Wan21', 512, True
        owner._opt = Mock(return_value=8)
        rgb = _torch.zeros(1, 3, 8, 8)
        rgb[:, 0] = 1
        owner.taesd = SimpleNamespace(
            upscale_ratio=1,
            decode_video=Mock(side_effect=_torch.OutOfMemoryError("simulated bulk allocation failure")),
            decode=Mock(return_value=rgb),
        )
        latent = _torch.zeros(2, 4, 8, 8)
        for _ in range(2):
            frames, rate = owner._process_taesd_batch(latent, window_seconds=1)
            self.assertEqual(len(frames), 2)
            self.assertEqual(rate, 2)
            self.assertEqual(frames[0].mode, "RGB")
            self.assertEqual(frames[0].getpixel((0, 0)), (255, 0, 0))
        self.assertEqual(owner.taesd.decode_video.call_count, 1)
        owner.max_res = 256
        owner._process_taesd_batch(latent, window_seconds=1)
        self.assertEqual(owner.taesd.decode_video.call_count, 2)
        owner._process_taesd_batch(latent, full=True, limit=False)
        self.assertEqual(owner.taesd.decode_video.call_count, 3)

    def test_per_frame_preview_oom_skips_update_but_does_not_hide_review_failure(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual decoder tensors")
        self.env.update(torch=_torch, F=_torch.nn.functional)
        owner = self.previewer
        owner.model_name, owner.max_res, owner.is_video_taesd = 'Wan21', 512, True
        owner._opt = Mock(return_value=8)
        owner.taesd = SimpleNamespace(
            upscale_ratio=1,
            decode_video=Mock(side_effect=_torch.OutOfMemoryError("simulated bulk allocation failure")),
            decode=Mock(side_effect=_torch.OutOfMemoryError("simulated frame allocation failure")),
        )
        latent = _torch.zeros(2, 4, 8, 8)
        self.assertEqual(owner._process_taesd_batch(latent, window_seconds=1), ([], 1))
        with self.assertRaises(_torch.OutOfMemoryError):
            owner._process_taesd_batch(latent, full=True, limit=False)

    def test_video_fallback_encodes_rgb_audio_clip_for_injected_and_core_decoder_shapes(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual decoder tensors")
        try:
            import av
        except ModuleNotFoundError as error:
            if error.name != "av":
                raise
            self.skipTest("Run with ComfyUI's Python runtime to exercise real MP4 encoding")
        import numpy as np
        from PIL import Image
        self.env.update(torch=_torch, F=_torch.nn.functional, Image=Image, os=os)
        owner = self.previewer
        owner.model_name, owner.max_res, owner.is_video_taesd = 'Wan21', 512, True
        owner._opt = Mock(return_value=8)
        rgb = _torch.zeros(1, 3, 16, 16)
        rgb[:, 0] = 1
        folder_paths = ModuleType('folder_paths')
        with TemporaryDirectory() as temp, patch.dict(sys.modules, {'folder_paths': folder_paths}):
            folder_paths.get_temp_directory = lambda: temp
            for decoded in (rgb, rgb.movedim(1, -1).unsqueeze(1)):
                with self.subTest(shape=tuple(decoded.shape)):
                    owner.taesd = SimpleNamespace(decode=Mock(return_value=decoded))
                    frames, rate = owner._process_taesd_batch(_torch.zeros(2, 4, 16, 16), window_seconds=1)
                    audio = (np.zeros((1, 24000), dtype=np.float32), 24000)
                    path = self.env['_write_preview_clip'](frames, rate, audio)
                    self.assertIsNotNone(path)
                    with av.open(path) as clip:
                        self.assertEqual(len(clip.streams.video), 1)
                        self.assertEqual(len(clip.streams.audio), 1)
                        pixels = next(clip.decode(video=0)).to_ndarray(format="rgb24")
                        self.assertEqual(pixels.shape, (16, 16, 3))
                        self.assertGreater(int(pixels[0, 0, 0]), 240)
                        self.assertLess(int(pixels[0, 0, 1]), 10)

    def test_tiny_video_decoders_keep_preview_pixels_on_cpu_instead_of_stacking_on_gpu(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual decoder tensors")
        self.env['torch'] = _torch
        flat = self.env['_FlatTAEDecoder'].__new__(self.env['_FlatTAEDecoder'])
        gpu_frame = Mock()
        gpu_frame.movedim.return_value = gpu_frame
        gpu_frame.to.return_value = _torch.zeros(8, 8, 3)
        flat.decode = Mock(return_value=[gpu_frame])
        frames = flat.decode_video(_torch.zeros(1, 4, 2, 8, 8))
        self.assertEqual(frames.device.type, "cpu")
        self.assertEqual(tuple(frames.shape), (2, 8, 8, 3))

        temporal = self.env['_TAEHVDecoder'].__new__(self.env['_TAEHVDecoder'])
        temporal.device, temporal.dtype = "cuda:0", _torch.float16
        output = Mock()
        output.to.return_value = _torch.zeros(1, 3, 2, 8, 8)
        temporal.model = SimpleNamespace(decode=Mock(return_value=output))
        latent = Mock(device="cuda:0")
        frames = temporal._decode(latent)
        self.assertEqual(frames.device.type, "cpu")
        output.to.assert_called_once_with(device="cpu", dtype=_torch.float32)

    def test_tiny_video_decoders_drop_unplayed_frames_before_they_reach_the_host(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual decoder tensors")
        self.env['torch'] = _torch
        temporal = self.env['_TAEHVDecoder'].__new__(self.env['_TAEHVDecoder'])
        temporal.device, temporal.dtype = "cpu", _torch.float16
        decoded = _torch.arange(5, dtype=_torch.float16).reshape(1, 1, 5, 1, 1).expand(1, 3, 5, 2, 2)
        temporal.model = SimpleNamespace(decode=Mock(return_value=decoded))
        frames = temporal.decode_video(_torch.zeros(1, 4, 2, 1, 1), full=True, select=lambda count: [0, 4])
        self.assertEqual(frames.dtype, _torch.float16)
        self.assertEqual(tuple(frames.shape), (2, 2, 2, 3))
        self.assertEqual(frames[:, 0, 0, 0].tolist(), [0, 4])

        flat = self.env['_FlatTAEDecoder'].__new__(self.env['_FlatTAEDecoder'])
        flat.decode = Mock(side_effect=lambda x: x[:, :3])
        latent = _torch.arange(4, dtype=_torch.float32).reshape(1, 1, 4, 1, 1).expand(1, 3, 4, 2, 2)
        frames = flat.decode_video(latent, select=lambda count: [1, 3])
        self.assertEqual(flat.decode.call_count, 2)
        self.assertEqual(frames[:, 0, 0, 0].tolist(), [1, 3])

    def test_flat_video_fallback_decodes_a_single_temporal_frame_as_rgb(self):
        if _torch is None:
            self.skipTest("Run with ComfyUI's Python runtime to exercise actual decoder tensors")
        from PIL import Image
        self.env.update(torch=_torch, Image=Image)
        flat = self.env['_FlatTAEDecoder'].__new__(self.env['_FlatTAEDecoder'])
        flat.device, flat.dtype = "cpu", _torch.float32
        flat.model = _torch.nn.Conv2d(4, 3, 1)
        with _torch.no_grad():
            flat.model.weight.zero_()
            flat.model.bias.copy_(_torch.tensor([1, 0, 0]))
            self.previewer.taesd, self.previewer.is_video_taesd = flat, True
            image = self.previewer.decode_single_frame(_torch.zeros(1, 4, 8, 8))
        self.assertEqual(image.mode, "RGB")
        self.assertEqual(image.size, (8, 8))
        self.assertEqual(image.getpixel((0, 0)), (255, 0, 0))

    def test_muted_audio_only_exposes_unmute_control_without_decoding(self):
        owner = self.previewer
        owner.model_name = 'MiniMaxH3AV'
        owner._apply_live = Mock(return_value=True)
        owner._paused, owner._muted = False, True
        owner._show_video, owner._play_audio = False, True
        owner._review_use, owner._review_needs = False, False
        owner._audio_enabled, owner._audio_idle = True, False
        owner.server = SimpleNamespace(last_node_id="1", client_id="client", send_sync=Mock())
        owner._decode_preview_audio = Mock()
        self.env['_note_prompt'] = Mock()
        for _ in range(2):
            owner.decode_latent_to_preview_image('JPEG', Mock())
        owner._decode_preview_audio.assert_not_called()
        owner.server.send_sync.assert_called_once_with(
            "PM_latentpreview_clip", {"id": "1", "picture": False}, "client")

    def test_muting_after_an_audio_clip_restarts_the_jpeg_preview_loop(self):
        owner = self.previewer
        owner._suppress_preview = False
        owner._jpeg_loop = True
        owner._jpeg_timing = (1, 4)
        owner.server = SimpleNamespace(last_node_id="1", client_id="client", send_sync=Mock())
        owner._send_preview_frame = Mock()
        self.env.update(os=os, time=SimpleNamespace(time=lambda: 1))
        owner._announce_clip('/tmp/fb_latent_preview.mp4', 4)
        self.assertFalse(owner._jpeg_loop)
        owner._emit_jpegs(['frame'], 4)
        self.assertEqual(owner.server.send_sync.call_args.args[0], 'PM_latentpreview')
        owner._send_preview_frame.assert_called_once_with('frame', 0, 1)

    def test_jpeg_timing_is_resent_when_live_duration_or_rate_changes(self):
        owner = self.previewer
        owner._suppress_preview = False
        owner._jpeg_loop = False
        owner._jpeg_timing = None
        owner.server = SimpleNamespace(last_node_id="1", send_sync=Mock())
        owner._send_preview_frame = Mock()
        owner._emit_jpegs(['frame'] * 30, 6)
        owner._emit_jpegs(['frame'] * 30, 6)
        self.assertEqual(owner.server.send_sync.call_count, 1)
        owner._emit_jpegs(['frame'] * 60, 6)
        self.assertEqual(owner.server.send_sync.call_args.args[1], {'length': 60, 'rate': 6, 'id': '1'})
        owner._emit_jpegs(['frame'] * 60, 5.9)
        self.assertEqual(owner.server.send_sync.call_count, 3)
        self.assertEqual(owner.server.send_sync.call_args.args[1]['rate'], 5.9)

    def test_default_download_is_atomic_checked_and_not_repeated(self):
        self.env.update(os=os, _download_lock=Lock(), _download_attempted=set())
        payload = b'preview model'
        cfg = dict(self.env['TAESD_INJECTIONS']['moss'], sha256=hashlib.sha256(payload).hexdigest())
        with TemporaryDirectory() as directory:
            folder_paths = ModuleType('folder_paths')
            folder_paths.get_folder_paths = Mock(return_value=[directory])
            self.env['_preview_vae_path'] = Mock(return_value=None)
            with patch.dict(sys.modules, {'folder_paths': folder_paths}), \
                    patch('urllib.request.urlopen', return_value=io.BytesIO(payload)) as download:
                self.ensure_preview_vae('taef2.safetensors', cfg)
                target = Path(directory) / cfg['download_file']
                self.assertEqual(target.read_bytes(), payload)
                self.assertEqual(list(Path(directory).iterdir()), [target])
                self.ensure_preview_vae('taef2.safetensors', cfg)
                download.assert_called_once_with(cfg['download_url'], timeout=30)

    def test_download_skips_existing_and_custom_files_and_cleans_failures(self):
        self.env.update(os=os, _download_lock=Lock(), _download_attempted=set())
        cfg = self.env['TAESD_INJECTIONS']['moss']
        with TemporaryDirectory() as directory:
            folder_paths = ModuleType('folder_paths')
            folder_paths.get_folder_paths = Mock(return_value=[directory])
            self.env['_preview_vae_path'] = Mock(return_value='vae/existing.safetensors')
            with patch.dict(sys.modules, {'folder_paths': folder_paths}), \
                    patch('urllib.request.urlopen') as download, patch('builtins.print') as log:
                ensure = self.ensure_preview_vae
                ensure('taef2.safetensors', cfg)
                self.env['_preview_vae_path'].return_value = None
                ensure('custom/taef2.safetensors', cfg)
                download.assert_not_called()
                download.return_value = io.BytesIO(b'bad checksum')
                ensure('taef2.safetensors', cfg)
                self.assertEqual(list(Path(directory).iterdir()), [])
                self.assertIn('checksum mismatch', str(log.call_args_list))
                ensure('taef2.safetensors', cfg)
                download.assert_called_once()
                self.env['_download_attempted'].clear()
                download.side_effect = OSError('offline')
                ensure('taef2.safetensors', cfg)
                self.assertEqual(list(Path(directory).iterdir()), [])
                self.assertIn('offline', str(log.call_args_list))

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
        previewer._audio_waiting = False
        previewer._audio_latent = object()
        previewer._audio_vae_name = "audio.safetensors"
        # Once the VAE arrives, reaching model sampling lookup proves decode
        # was retried rather than blocked by a permanent unavailable flag.
        previewer._model_patcher = Mock()
        previewer._model_patcher.get_model_object.side_effect = RuntimeError("decode reached")
        self.env['find_workflow_vae'] = Mock(side_effect=[None, None] + [object()] * 5)
        with patch("builtins.print") as log:
            self.assertIsNone(previewer._decode_preview_audio(0.5))
            self.assertIsNone(previewer._decode_preview_audio(0.5))
            self.assertEqual(log.call_count, 1)
            self.assertIsNone(previewer._decode_preview_audio(0.5))
            previewer._model_patcher.get_model_object.assert_called_once_with("model_sampling")
            self.assertFalse(previewer._audio_waiting)
            for _ in range(4):
                self.assertIsNone(previewer._decode_preview_audio(0.5))
            self.assertEqual(log.call_count, 2)  # One warning each for unavailable and failed.
            self.assertGreater(previewer._model_patcher.get_model_object.call_count, 1)
            self.assertLess(previewer._model_patcher.get_model_object.call_count, 5)

    def test_batch_preview_off_skips_decoder_and_resets_after_interruption(self):
        tree = ast.parse(SOURCE.read_text())
        names = {"sampler_preview", "get_latent_video_previewer"}
        hooks = [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef) and node.name in names]
        self.env.update(functools=functools, contextmanager=contextmanager,
                        _sampler_preview=ContextVar("preview", default=True), _active_previewer=self.previewer)
        module = self.env["_latent_preview_module"]
        decoder = object()
        module.get_previewer = original = Mock(return_value=decoder)
        exec(compile(ast.Module(body=hooks, type_ignores=[]), str(SOURCE), "exec"), self.env)
        with self.assertRaises(InterruptedError):
            with self.env["sampler_preview"](False):
                self.assertIsNone(module.get_previewer("cpu", object()))
                original.assert_not_called()
                self.assertIsNone(self.env["_active_previewer"])
                raise InterruptedError
        self.assertIs(module.get_previewer("cpu", object()), decoder)
        original.assert_called_once()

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
        self.assertEqual(fps, 18)
        self.assertEqual(len(picks), 90)

    def test_decoded_frame_shortfalls_never_shorten_the_requested_duration(self):
        for model in ('MiniMaxH3AV', 'Wan21', 'LTXV', 'unknown'):
            for count in (1, 30, 59, 90, 193, 237, 240, 300):
                for requested in (1, 8, 24):
                    with self.subTest(model=model, count=count, requested=requested):
                        picks, fps = self.env['frame_picks'](count, 10, model, requested)
                        self.assertAlmostEqual(len(picks) / fps, 10)
                        self.assertEqual(len(picks), len(set(picks)))
                        self.assertEqual(picks[0], 0)
                        self.assertLess(picks[-1], count)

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
        self.assertIn('preview_images', keys)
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