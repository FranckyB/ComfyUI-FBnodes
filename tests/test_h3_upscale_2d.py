"""Tiny CPU inference fixtures for the MiniMax H3 2D latent upscaler."""

from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import torch


model_type = runpy.run_path(str(Path(__file__).resolve().parents[1] / "py" / "h3_upscale_2d.py"))["H3Upscaler2D"]
vae = SimpleNamespace(LATENTS_MEAN=[0.5] * 24, LATENTS_STD=[1.5] * 24)


def model(features=96):
    # Shape hints for a small version of the released residual/temporal layout.
    state = {
        "resizer.conv_in.weight": torch.empty(8, 24, 3, 3),
        "resizer.embed.linear.0.weight": torch.empty(16, features),
    }
    for index, side in enumerate(("in_blocks", "out_blocks")):
        state[f"resizer.{side}.0.in_layers.2.weight"] = torch.empty(8, 8, 3, 3)
        state[f"temporal_blocks.{index}.dwconv.weight"] = torch.empty(8, 1, 5, 1, 1)
    with torch.random.fork_rng(devices=[]):
        torch.manual_seed(4)
        return model_type(state, 2, torch.float32).eval()


class H3Upscale2DTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.addClassCleanup(torch.set_num_threads, torch.get_num_threads())
        torch.set_num_threads(1)

    def test_reject_3d_checkpoint(self):
        with self.assertRaisesRegex(ValueError, "3D"):
            model_type({"conv_in.weight": torch.empty(8, 24, 3, 3, 3)}, 2, torch.float32)

    @patch.dict(sys.modules, {"comfy.ldm.minimax.vae": vae})
    def test_temporal_seams_match_single_pass_and_do_not_change_input(self):
        net = model()
        x = torch.randn(1, 24, 67, 4, 6)
        original = x.clone()
        actual = net(x, (67, 8, 12))
        self.assertEqual(tuple(actual.shape), (1, 24, 67, 8, 12))
        with patch.dict(net._chunk.__globals__, {"SLAB": 128, "CHUNK": 128}):
            expected = net(x, (67, 8, 12))
        torch.testing.assert_close(actual, expected, rtol=2e-5, atol=3e-5)
        self.assertTrue(torch.equal(x, original))

    @patch.dict(sys.modules, {"comfy.ldm.minimax.vae": vae})
    def test_only_tier_weights_respond_to_sharpness(self):
        x = torch.randn(1, 24, 7, 4, 6)
        for features in (64, 96):
            net = model(features)
            original = net(x, (7, 6, 8))
            net.sharpness = 6
            self.assertEqual(torch.equal(original, net(x, (7, 6, 8))), features == 64)
