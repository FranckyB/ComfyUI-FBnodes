# Animated Latent Preview

The film-strip button in ComfyUI's top bar. It turns the sampler's live preview into a short looping clip of your video, with sound, that sharpens with every step. Image models get live previews too.

[Back to the main README](../README.md)

## Getting started

1. Turn it on in **Settings > FBnodes > Video Sampling > Animated Latent Preview**.
2. In **Settings > Execution > Live preview method**, choose **TAESD** or **Auto**. With **None**, nothing is previewed; with **Latent2RGB**, previews are faster but only rough colors. The film-strip button shows a yellow warning and a badge until this is set.
3. Queue your workflow. Each sampler shows its preview right on the node, and on the subgraph containing it.

If VideoHelperSuite's own latent preview is turned on, FBnodes steps aside and lets it handle previews.

## The preview menu

Click the film-strip button to open the menu.

- **Images / Video / Audio**: turn each kind of preview on or off on its own. Turning off Video leaves image previews on
- **Video limits** (video only; images always show at full size):
  - **Seconds**: how much of the start of the video to preview (1 to 30). It never goes past the clip's real length
  - **Resolution**: **Max / 1024 / 512 / 256** (default 512), the longest side of the preview
  - **Frame rate**: playback speed of the preview. It's rounded to a rate that divides evenly into your model's frame rate (MiniMax H3: 6, 12 or 24; Wan: 4, 8 or 16)
- **Preview VAE**, per model (MiniMax, LTX, Krea2, MOSS Image):
  - **Video / Image**: **Default** uses the recommended small preview model, **Off** goes back to ComfyUI's standard preview, or pick another compatible file
  - **Audio** (MiniMax and LTX): the audio VAE to use for sound. Files already loaded in your workflow are listed first

Changes take effect on the next sampling step.

## While it renders

- **Starts right away**: as soon as a sampler starts, you see where it starts from. A new video shows its starting noise (with any fixed image-to-video frames visible in it). An upscale or refine pass shows the video it's improving, and plays its soundtrack if that's kept
- **Sharpens each step**: the same leading part of the video is shown again after every step, so you can watch it come together
- **Click to pause**: click a video or audio preview to pause it, click again to resume. While paused, FBnodes skips preview work entirely, so the render itself goes a little faster. A pause you choose stays on across samplers and new runs until you click again (or reload the page)
- **Mute** keeps the picture moving but skips the sound, which also saves the work of building a clip with audio
- **Spinning icon**: a fresh picture or sound is on its way. When you resume during a render, the icon stays until a new update arrives, even while the last preview keeps playing
- **Between samplers**: the preview pauses on its own when one sampler hands over to the next, and picks up as soon as the next one starts. Opening Video Review pauses it too. None of these override a pause you chose
- **New run**: old video previews are cleared. If a preview can't show its starting point (for example while paused), it opens a blank area shaped like your video instead
- **After the run**: a preview that stayed paused the whole time has nothing to play, so it drops its pause icon. Your pause still applies to the next run
- **Image models** show every image in the batch at full size, cycling through them, with no pause or limits

Pausing and muting only affect previews. They never pause sampling, and never stop Video Review from getting the clip it needs.

## Sound

Sound previews work with MiniMax H3 and LTX:

1. Choose the audio VAE for your model in the preview menu.
2. Load that same VAE in your workflow (Load VAE, or LTXV Audio VAE Loader).

FBnodes uses the VAE your workflow already loaded; it never loads a second copy. If the VAE isn't loaded yet on the first step, the preview keeps trying on later steps.

Sound is on when you open ComfyUI. If you mute it, it stays muted across samplers and runs until you unmute or reload the page.

Sound that hasn't changed isn't decoded again. In a multi-pass workflow where the upscale passes keep the first pass's audio, every pass reuses that sound. A new run starts fresh.

## Video Review

With **Use Preview VAE** on, Video Review plays the clip this preview already made, at the full length and size of the video, so there's nothing extra to decode before you review. It's written once, on the sampler's last step.

## Memory and speed

The preview is designed to stay out of your render's way:

- It uses small preview models, previews only the leading part of the video, and shrinks the latent before decoding
- Decoded frames go straight to system memory instead of piling up on the GPU, and only the frames that will play are kept
- For extra detail, previews decode up to 50% larger than the chosen size (768 for a 512 preview) and then scale down. **Max** decodes at full size with no scaling
- If the GPU runs short on memory, the preview first drops to the chosen size, then to decoding one frame at a time, and as a last resort skips that update with a warning in the console. It never stops your render. Changing the resolution tries the larger size again
- Lowering the resolution to 512 or 256 helps when memory is nearly full. Video Review's full-size clip is separate and isn't affected by this setting

How much you save depends on your model, resolution and hardware.

## True-color previews for MiniMax, LTX, Krea2 and MOSS Image

ComfyUI shows only rough-color previews for these models. FBnodes adds true-color previews for them. You can choose a different file, or turn this off per model, in the preview menu or under **Settings > FBnodes > Preview Injection**.

The default preview models download automatically into your first `vae_approx` folder the first time a model is previewed with **TAESD** or **Auto**. Files you already have in `vae_approx` or `vae` are used as they are, and files you picked yourself are never downloaded or replaced. Downloads are checked for integrity before use. The first preview may pause briefly while downloading.

Working offline? Download the file for each model you use into `ComfyUI/models/vae_approx/`:

- **MiniMax H3**: [taeh3.safetensors](https://huggingface.co/Kijai/MiniMax-H3-TAE/tree/main/vae_approx)
- **LTX**: [taeltx2_3.safetensors](https://huggingface.co/Kijai/LTX2.3_comfy/tree/main/vae)
- **Krea2**: [TAE_Krea2_AcademiaSD.safetensors](https://huggingface.co/AcademiaSD/TAE-Krea-2)
- **MOSS Image**: [taef2.safetensors](https://huggingface.co/madebyollin/taef2), the FLUX.2 tiny autoencoder. Other FLUX.2 models keep their usual preview

If a download fails, that model keeps ComfyUI's standard preview, and the console shows the error and where to get the file. Install it yourself, or restart ComfyUI to try again; it doesn't retry on every step.

**Krea2**: also turn on **Display animated or subgraph previews when sampling** in ComfyUI's settings. For a different Krea2 file, enter its name (with any subfolder under `models/vae_approx`) in **Settings > FBnodes > Preview Injection**; leave it blank for the default. This doesn't change Wan previews.

**MOSS Image**: choose **Default (taef2)**, or another TAEF2 checkpoint (full or decoder-only). **Off** returns to ComfyUI's standard preview.
