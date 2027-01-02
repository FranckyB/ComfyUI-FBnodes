# ComfyUI-FBnodes

A grab bag of handy ComfyUI nodes I built for my own workflows and figured someone else might enjoy too: saving and loading video, image and audio, LoRA helpers, switches, outpainting, clip stitching, and live animated previews while your video renders.

For a quick guide to the nodes, see [docs/README.md](docs/README.md).

## Appearance

**UI update in 1.6.0:** FBnodes has a refreshed look, shared with Prompt Manager and H3 RefMod Picker, on the classic canvas and in Nodes 2.0.

Pick a look under **FBnodes > Appearance > Node appearance**: **Midnight Harbor** (the default), **Porcelain** (light), **Quiet Graphite**, **Ember Workshop** or **Twilight Garden**. **Theme default** follows ComfyUI's own colors. The choice applies to all three packs, on existing and new nodes, and leaves outlines you colored yourself alone.

## Canvas Tweaks

Optional touches for the classic canvas, all off by default, in the top menu under **FBnodes > Canvas Tweaks**:

- **Fix node selection outline**: selection, running and error outlines stay inside the node instead of spilling onto its neighbors
- **FBnodes-style controls**: gives ComfyUI's built-in controls and text boxes the FBnodes shape, without changing their colors
- **Selected FBnodes colors for new nodes**: new nodes you add take your FBnodes appearance's colors. Existing nodes and loaded workflows are unchanged

## Toolbar Tools
Besides its nodes, FBnodes adds two buttons to ComfyUI's top bar.

### 🔍 Remap Missing Models
Opened a workflow made on another machine and the models show as missing? Click the magnifier: FBnodes finds your local copies and points the nodes at them, even when they sit in a different subfolder or are another precision (fp8 / fp16 / bf16) of the same model. It covers checkpoints, diffusion models, LoRAs, text encoders, VAEs, ControlNets and upscale models, and only changes the open workflow, so save it if you like the result.

[How it finds matches](docs/remap_missing_models.md)

### 🎞️ Animated Latent Preview
Watch your video take shape while it renders, with sound. Instead of a single still, each sampler shows a short looping clip of the start of your video that sharpens with every step. Works with Wan, LTX, MiniMax H3, Hunyuan and other video models, and gives live previews for image models too (including Krea2 and MOSS Image). Click the film strip to choose what to preview, how long, and at what size.

Turn it on in **Settings > FBnodes > Video Sampling > Animated Latent Preview**, and set ComfyUI's **Settings > Execution > Live preview method** to **TAESD** or **Auto**. The film strip shows a yellow warning until that's set.

- **Starts right away**: a new video shows its starting noise; an upscale or refine pass shows the video it's improving, with its sound
- **Audio previews** normally need the same audio VAE selected in the menu and loaded in the workflow. **MiniMax H3 Upscaler+** reuses the locked soundtrack decoded for the final video. Keep Audio enabled and select a MiniMax audio VAE to hear it. A yellow **!** means no audio VAE is selected. A red **!** means the selected VAE is missing or differs from the workflow’s audio VAE.
- **Click to pause**: pausing skips preview work, so your render runs a little faster. Mute keeps the picture and skips the sound
- **True-color previews** for MiniMax, LTX, Krea2 and MOSS Image, downloaded automatically the first time you use them
- **Light on your render**: if memory gets tight, the preview shrinks or skips an update; it never stops your render
- **Video Review** can play the preview's clip directly, with nothing extra to decode

[Full guide: menu, sound, memory and offline downloads](docs/latent_preview.md)

## Nodes :

(Screenshots below use the default **Midnight Harbor** look.)

### Load Image+

<p align="center"><img src="docs/images/nodes/load_image_plus.png" alt="Load Image+" width="420"></p>

An image loader with a built-in editor.

- **Browse input or output**: switch folders on the node, with a thumbnail browser and subfolders
- **Drag-and-Drop / Paste**: Drop or paste images or videos onto the node, supports pasting paths as well
- **Previous / Next**: ‹ › beside Source, or ← / → with the pointer over the node
- **Pick a frame from a video**: load the exact frame you see; ▶ plays the video on the node
- **Drag-and-drop or paste** images and videos onto the node
- **Full-screen preview**: ‹ › (and ← / → on pictures) step through the folder
- **Paint masks** right on the node
- **Crop and flip**: free, source or fixed aspect ratio, exact pixel values, Flip X / Flip Y
- **Pad for outpainting**: drag any edge outward or type exact pixels. The new area comes out gray, with a soft-edged mask ready for an outpaint workflow
- **Rotate** by any angle (Shift snaps to 15°) or by 90°; opened corners are filled and masked like padding
- **Scale and Step**: resize to a megapixel budget or by a factor, and snap the size to a multiple of 8 to 64
- **Slide and centre**: in Crop and Pad, drag a side's label to slide the crop or canvas, or press its centre button
- **Options**: each tool's settings fold away, with a reset per tool and one to clear every edit
- **Outputs**: `image` (with all edits), `mask`, and `original` (the file as loaded)


### Load Video+

<p align="center"><img src="docs/images/nodes/load_video_plus.png" alt="Load Video+" width="360"></p>

The same browser and handling as Load Image+, for videos. Pair it with **Get Video Components+** to get frames, audio and more.

- **Browse input or output**: Thumbnail browser with subfolder navigation
- **Previous / Next**: ‹ › beside Source, or ← / → with the pointer over the node
- **Trim**: set In and Out under Edit > Trim; you see the exact edge frame while you move it
- **Full-screen player**: ‹ › step through the folder. Formats the browser can't play open in your system player
- **Drag-and-Drop Support**: Drop video files directly onto the node
- **VIDEO Output**: Outputs a VIDEO, ready to pipe into Get Video Components+

### Load Audio+

<p align="center"><img src="docs/images/nodes/load_audio_plus.png" alt="Load Audio+" width="360"></p>

The same browser and handling as Load Image+ and Load Video+, for audio.

- **Browse input or output**: Thumbnail browser with subfolder navigation
- **Drag-and-Drop Support**: Drop audio files directly onto the node
- **Previous / Next**: ‹ › beside Source, or ← / → with the pointer over the node
- **Trim**: drag in/out handles on the waveform; playback loops inside your selection
- **Outputs**: the trimmed `AUDIO` and its `duration` in seconds

### Save Video+

<p align="center"><img src="docs/images/nodes/save_video_plus.png" alt="Save Video+" width="420"></p>

Save video with its workflow, date-stamped filenames, and a player right on the node. Settings sit under **Options**.

- **Encoding: auto** (default): keeps the quality settings you chose in Create Video (bit depth, HDR, H.264 / AV1 / ProRes). An already encoded video is saved as is, without re-encoding
- **Encoding: custom**: H.264 (8-bit) or H.265 (10-bit), with your choice of chroma and quality (CRF)
- **Save off**: just preview the result without filling your output folder
- **Browser playback**: if the browser can't play the video, open it in the system player or enable **Create H.264 previews for unsupported videos** in **Settings > FBnodes > Save Video+**. This creates a temporary copy and is off by default
- Turn on **Data** and connect the sampled `latent` to save a matching `.latent` beside the video. Connect `manager_data` from **Prompt Manager** and `references` from **Collect H3 References** to include the recipe and media.
- **Filename tokens**: `%date%` (26-11-22), `%time%` (14-05-09), `%yy%` `%year%` `%month%` `%day%` `%hour%` `%minute%` `%second%`, `%width%` `%height%`, `%elapsed%` (seconds the run took). The (i) beside Filename lists them

### Save Image+

<p align="center"><img src="docs/images/nodes/save_image_plus.png" alt="Save Image+" width="420"></p>

Save images with date-stamped filenames, an optional before/after compare, and an optional review before anything is written. Settings sit under **Options**.

- **Formats**: PNG (8 or 16-bit), EXR (16 or 32-bit float, for compositing and grading) and AVIF (small files, with HDR support)
- **Review**: the run pauses and your images appear in this workflow tab. Pick the ones to keep and click **Send**. The timer keeps running across tabs until you pick an image. A reminder sounds every 30 seconds until you interact. If it runs out, everything is saved
- **Compare**: hover the preview to wipe between the result and the Compare image; a batch shows as a grid
- **Workflow included**: every format keeps the workflow. Drop a saved EXR back onto ComfyUI to reopen its workflow, just like a PNG
- **Filename tokens**: same as Save Video+

EXR, AVIF and 16-bit PNG need a recent ComfyUI (one with Save Image (Advanced)). The node shows HDR and EXR images as a regular picture; the saved file keeps its full range.

### Video Review

<p align="center"><img src="docs/images/nodes/video_review.png" alt="Video Review" width="340"></p>

Check the first pass before spending time on the upscale. Video Review opens in the workflow that queued it. Small clips zoom to roughly 800 px on the long edge, using whole-number steps when space allows.

- **Proceed, Cancel or Requeue**, with a countdown you can pause. <kbd>Space</kbd> plays / pauses, <kbd>←</kbd> <kbd>→</kbd> step a frame, <kbd>Enter</kbd> proceeds
- **Timeout** controls what happens if nobody answers. The countdown continues in other tabs. Set it to 0 to wait indefinitely
- **Use Preview VAE** (on): plays the clip the live preview already made, so there's nothing extra to decode. Turn it off and connect `video_vae` and `audio_vae` for a full-resolution review
- **Outputs**: the latents, unchanged, and `video`: the review clip. Plug it into **Save Video+** with Save off to keep it on the canvas. It's a quick preview-quality copy; save your final video from the latents

LTX Review Preview is now legacy: use Save Video+ on the `video` output instead.

### Load Checkpoint+ / Load Diffusion Model+ / Load LoRA+

<p align="center">
  <img src="docs/images/nodes/load_checkpoint_plus.png" alt="Load Checkpoint+" width="280">
  <img src="docs/images/nodes/load_diffusion_model_plus.png" alt="Load Diffusion Model+" width="280">
  <img src="docs/images/nodes/load_lora_plus.png" alt="Load LoRA+" width="280">
</p>

Model loaders built for large libraries.

- **Filter as you type**: comma-separated words that must all match, e.g. `sdxl, anime` or `wan, fp8, low`
- **Grouped by folder**, with clean names (no file extensions)
- **Load LoRA+** applies the LoRA at `strength_model`, or with no model connected, simply outputs the chosen name for other nodes
- **Outputs**: the model (plus CLIP and VAE for checkpoints) and the chosen filename

### Visual LoRA Picker+

<p align="center"><img src="docs/images/nodes/visual_lora_picker.png" alt="Visual LoRA Picker+" width="340"></p>

Pick LoRAs by their image or video previews instead of scrolling through boring filenames.

- Save a matching preview beside the LoRA, such as `model.webm` or `model.jpg` beside `model.safetensors`.
- Images (PNG, JPG, JPEG, WebP) take priority over videos (MP4, WebM, MOV, AVI).
- Select the **(none)** thumbnail to clear the LoRA
- Use the **Back** thumbnail to go to the parent folder
- **Previous / Next**: ‹ › beside LoRA, or ← / → with the pointer over the node
- One strength value for model and clip
- Adds to an incoming `LORA_STACK`, or starts a new one

### Crop Image+

<p align="center"><img src="docs/images/nodes/crop_image_plus.png" alt="Crop Image+" width="380"></p>

Drag a crop box on the node, with optional aspect-ratio presets and a live preview. A new image resets the crop. The image and its mask are cropped together.

### Clip Stitcher

<p align="center"><img src="docs/images/nodes/clip_stitcher.png" alt="Clip Stitcher" width="640"></p>

Join several video clips into one, with optional cross-dissolves. No generation, just editing.

- **Pick clips** from input, output or anywhere on disk; it remembers the last folder
- **Select several**: Shift-click for a range, or click and drag across files
- **Reorder** by dragging, switch clips on or off, hover to preview
- Use **Trim** to set In and Out in seconds for video or frames for H3 latents. **Blend** crossfades into the next clip. **Fade** ends the last clip on black.
- In **H3 latents**, open **Options** to choose the video and audio VAEs. Add matching-size latents or use video rows with matching latents. Click **ⓘ** to inspect a clip.
- Matching Before and After links set the initial cuts and crossfade audio for 0.12 seconds. Both frame numbers are inclusive, starting at 0. Reordering clips updates untouched cuts and keeps manual edits.

### Crop Audio+
Trim an incoming audio between two points in seconds. Kept for older workflows: use the core **Trim Audio Duration** node, or Trim on Load Audio+ / Load Video+.

### VACE Stitcher

<p align="center">
  <img src="docs/images/nodes/vace_stitcher.png" alt="VACE Stitcher" width="340">
  <img src="docs/images/nodes/vace_stitcher_options.png" alt="VACE Stitcher Options" width="280">
</p>

Generate smooth AI transitions between video clips, all in one node, using Wan 2.2 VACE.

- **Clip browser**: pick clips from input or output, select several at once
- **Reorder** by dragging, switch clips on or off, hover thumbnails
- **Two-stage sampling** with the high-noise and low-noise models, for clean transitions
- **Smooth joins**: eased crossfades, with optional color matching
- **Lossless clips**: uses a clip's saved latent when there is one, avoiding a lossy video decode
- **Resumable**: finished transitions are kept, so a re-run only makes the missing ones
- **Options node**: connect **VACE Stitcher Options** to fine-tune, or rely on the defaults

Inspired by [__Bob__](https://civitai.com/user/__Bob__)'s [Wan VACE Clip Joiner workflow](https://civitai.com/models/2024299/wan-vace-clip-joiner-smooth-ai-video-transitions-for-wan-ltx-2-hunyuan-and-any-other-video-source) on CivitAI.


### Collect H3 References

Connect the same `references` output to **Save Video+** or **Save Latent+**. Each collector accepts up to 9 images, 3 videos (frame batches), 3 matching soundtracks and 3 standalone audio clips. Pair each soundtrack with its video by number. The collector works with FBnodes alone or with H3RefModPicker installed.

### Unpack H3 References

Connect `references` from **Collect H3 References** or **Load Latent+** to get the individual numbered inputs back. Unused outputs return `None`.

### Save Latent+

Save a latent for another pass or an automatic upscale. Type a filename or connect `filename` from **Save Video+** to use the same folder and name. Preview-only runs skip the linked save.

- Connect `manager_data` from [Prompt Manager V2](https://github.com/FranckyB/ComfyUI-Prompt-Manager) to keep prompts, LoRAs and RefMods. The recipe also includes the model, sampler settings and MiniMax H3 conditioning mode when detected.
- Connect **Collect H3 References** or leave `references` empty to keep media already in the latent. Use the first two images for first and last frames. Video frames keep their original precision and can make large files.
- Supply an optional `thumbnail` for the file browser. Otherwise a linked video supplies its first frame.

### Load Latent+

Choose a `.latent` file with the folder button or step through the folder with the arrows. Preview the saved prompts, LoRAs, RefMods and reference images before running. Click a thumbnail to enlarge it or use the open button on the matching video. The `latent` output carries the samples, recipe, saved video settings and references. The `references` output provides the saved media directly, or an empty collection if none were saved. No matching video is needed. Keep any separate recipe JSON beside the latent.

For automatic **Before** updates, start with `(none)` and enable **Use last saved** on **Load Latent+**. Turn on **Save** and **Data** in **Save Video+** and connect the sampled latent. Each paired save in this workflow selects the next shot’s starting point. Queue one shot at a time. Run **Load Latent+** alone to refresh, or turn the toggle off to pick a shot manually.

### MiniMax H3 Continuity+ (WIP)

Build a sequence one shot at a time. Inspired by Geiru Context Suite. Route the H3 model and positive conditioning through **Continuity+** to the guider and send its latent to the sampler.

- Start with **Keystone**, **Before** and **After** empty. Save the full sampled latent with **Save Video+ → Data**. Use **Load Latent+** to pick any saved shot for each role.
- **Before** anchors the opening. **After** anchors the ending. Use both for an insert. Match the draft dimensions. With **Before**, the model temporarily uses the keystone in the first held slot and restores the real frames after sampling. Without the model connection, holds stay locked and the keystone is an image reference.
- **Before hold** and **After hold** default to 22 frames. Each connected side adds 17 transition frames automatically. **Before** redraws the last 17 frames of the overlap and **After** redraws the first 17. **Hold audio** covers the full overlap.
- Stitch full shots for automatic cuts. For manual editing, **Trim H3 Overlap+** removes the held frames and audio. Connect the next latent to remove the ending it redraws, or the previous insert to remove the opening it redraws. Keep the full drafts for upscaling.

Try the [draft workflow](example_workflows/H3_Continuity.json) at 416 × 256 (about 0.1 MP), then the [upscale workflow](example_workflows/H3_Upscale.json). The draft uses Prompt Manager and H3RefModPicker. Select your H3 Ref2VA model, encoders and matching sampler settings before running.

### MiniMax H3 Upscaler+

Connect **Load Latent+ → MiniMax H3 Upscaler+ → Save Video+**. The node reuses the saved prompt, LoRAs and references, keeps the original audio and frame count, and scales to the target megapixels. Prompt Manager is optional. Active RefMods need H3RefModPicker.

- **Automatic** reads the saved conditioning mode. For older files with only one or two images, it treats them as first and last frames.
- Both modes prefer `latent`. With only `video`, the node encodes at 24 fps and looks for a recipe in the matching latent, JSON sidecar or video metadata.
- **Manual** lets you choose conditioning and override `manager_data`, `prompt` or references.
- **Presets** contains the seed and sampler settings. Choose **fixed** to repeat a seed or **randomize** for a new one.
- **Models** groups the diffusion model, CLIP, both VAEs and the optional Turbo LoRA. **Upsamplers** contains the upscaler and optional Refiner LoRA. Each section has its own file filter. Click a recommended filename in **?** to copy it.
- Both upscalers default to **2D**. Select matching [MiniMax H3 2D weights](https://huggingface.co/LBH-123-AI/Minimax_h3_latent_Upscaler) in `models/latent_upscale_models`. For **2D**, **Sharpness** ranges from 1 to 6 and defaults to 2. Older weights may ignore it.
- Connect both `video` and `latent` to **Save Video+** with **Data** on. A draft under the output folder saves alongside the original as `name_Upscale`.
- Use **MiniMax H3 Batch Upscaler+** for keystones and matching frames between clips.

### MiniMax H3 Batch Upscaler+ (WIP)

**Add clips** selects draft `.latent` files. Drag to set the cut order. Click **ⓘ** to check each prompt and its references.

- Click **Project** to browse `output/H3 Upscales`. **New project** saves the current settings, clip order and enabled states in `project.json`. Reopen the folder to restore them alongside the approved takes.
- Choose **Update project?** to save edits or **×** to keep them in the workflow only. For older folders without a preset, open the folder and click Save.
- Open **Options** for Upscale Passes, Presets, Models and Upsamplers. Each section remembers its open state.
- **Pass 1** defaults to 0.4 MP, 4 steps and 0.75 denoise. **Pass 2** refines the approved first pass at 1 MP, 2 steps and 0.35 denoise. Adjust either row or run **Both**.
- **Run** upscales queued **Keystone**, **Before** and **After** shots before the clips that need them on each pass. **Stitch** keeps your list order. Include the keystone or upscale it first in this project.
- A standalone shot keeps its own opening when an insert names it as **After**. Holds skip takes marked **Retake** until you approve a replacement. A missing neighbour or upscale triggers a warning and leaves that edge free.
- Both passes use temporary context noise inspired by Geiru Context Suite. Noise fades to zero where new motion begins. The full shared latent is restored before decoding and saving. With a 22-frame hold, Stitch switches to the incoming shot at shared frame 12 so its transition into new motion plays in full. The 17 redraw frames stay outside the hold.
- **Options → Presets → Attach Workflow** is off by default. Turn it on to reopen the original workflow by dragging a new upscale into ComfyUI. Stitched videos use the first enabled clip’s workflow.
- **Preview** uses your latent preview settings for **Run** and individual clips. Turn it off to skip preview decoding while keeping **Review** available.
- **Review** lets you approve each MP4 and latent pair or **Requeue** just that take with a new seed. Timeout cancels the run. Set it to 0 to wait indefinitely. With Review off, takes save automatically.
- **▶** beside **Generate** or **Retake** runs just that clip. Beside a take number it plays the video. Click the number to choose another take or mark a **Retake** for the next run.
- Preview saved takes with **▶** and click a take to use it. Pass 2 follows the selected Pass 1 take and shows **Generate** until it has an upscale. Further upscales of that take show **v2**, **v3**, and so on. Requeued takes stay available without replacing your selection.
- Click **Stitch** under either pass to assemble enabled clips from approved latents in list order. The adjacent **▶** plays that pass’s latest cut. Audio crossfades for 0.12 seconds within saved overlaps.
- Choose **Stitch quality** beside **Stitch clips**. **Draft** and **Standard** save H.264 at CRF 23 and 16. **Final** saves 10-bit H.265 4:2:2 at CRF 12. If your browser can’t play it, **▶** opens the system player. New nodes start on **Standard** unless changed in **Settings → FBnodes → MiniMax H3 Batch Upscaler+**.

### Get Latent Components+

Connect `latent` from **Load Latent+** or **Get Video Components+**. For an upscale subgraph, bring just that one connection inside and unpack it there.

- Send `latent` to the next sampling or upscaling stage. Connect `manager_data` to a blank Prompt Manager to restore the prompt, LoRAs and RefMods.
- Use `width`, `height`, `frame_count`, `fps` and `duration` (seconds) for timing and size. MiniMax H3 uses the current tensor shape and native 24 FPS. Other formats use the saved video details when available. Unknown values are empty.
- For MiniMax conditioning, connect `frame_count` to `length`. Use the upscaler’s target dimensions or unpack the upscaled MiniMax latent to obtain the new width and height.
- Connect `image_1`, `video_1`, `video_audio_1` or `audio_1` to reveal the next output of that type. Match video and soundtrack by number. Missing references return `None`. The count updates when you run the node.

### Get Video Components+
Get what you need from a video: `images`, `audio`, `fps`, `width`, `height`, `frame_count`, `duration`, the file path and info. It only reads frames or audio when those outputs are connected, so checking a video's size or length is instant and light on memory. Connect `latent` to load the matching latent. Connect `manager_data` to read the matching latent header, then JSON, then video metadata. With Prompt Manager installed, Recipe Extractor can also recover a saved Prompt Manager V2 recipe or infer settings from older workflows. Reading the recipe alone skips the latent tensors and video frames.

### Audio Mono to Stereo
Turns mono audio into stereo. Handy for video models that output mono sound.

### Switch Any
Choose between up to 10 named inputs. Only the selected branch runs, so the others cost nothing.

- Name the inputs with a comma or semicolon separated list
- Choose how many inputs to show (1-10)

### Free Memory
Put it on any connection between heavy stages, such as sampling and upscaling. It unloads models, collects garbage and clears unused device memory before passing the value through unchanged. Cached runs skip cleanup.

### If Any
True when something is connected and has a value: useful to check whether an image, latent, text or anything else is present. Empty, missing or `0` gives false.

### If/Else Switch+
Pass on `on_true` or `on_false` depending on a toggle. Only the active branch runs. Also outputs the toggle as `bool`.

### Seed+

<p align="center"><img src="docs/images/nodes/seed_plus.png" alt="Seed+" width="340"></p>

A minimal seed node with a die to randomize it.

- **Random** (the die, blue when on) picks a new seed each time you queue. **New** picks one right away. The field shows the seed that actually ran, the same one saved with your images
- A connected seed takes over and the buttons go idle

### Apply LoRA+

<p align="center"><img src="docs/images/nodes/apply_lora_plus.png" alt="Apply LoRA+" width="340"></p>

Apply a LoRA stack to a model (and CLIP). Works with Prompt Manager Advanced's LoRA stack.

- **H3 AdaLN** (MiniMax H3): some H3 LoRAs don't fully match the checkpoint they're used with, and ComfyUI skips part of them with a wall of `ERROR lora` lines. Turn this on to make them apply properly. It needs an H3 checkpoint of the other kind in `models/diffusion_models` (or an `h3_silu_temb_grid.safetensors`); without one, those parts are skipped quietly. Adapted from [ComfyUI-PlagueKind-Nodes](https://github.com/PlagueKind/ComfyUI-PlagueKind-Nodes)'

### LoRA List+

<p align="center"><img src="docs/images/nodes/lora_list_plus.png" alt="LoRA List+" width="400"></p>

A list of LoRAs for testing: add them from anywhere on disk, reorder, and switch each on or off.

- Double-click a LoRA in the browser to add it (with any others selected) right away
- Shift-click for a range, or click and drag across files
- Outputs the enabled LoRAs as full paths, and as plain names (`basenames`), one per line

### Merge LoRA+

<p align="center"><img src="docs/images/nodes/merge_lora_plus.png" alt="Merge LoRA+" width="400"></p>

Blend the LoRAs enabled in **LoRA List+** into one: try a mix without saving anything, or save it as a new LoRA.

- **Connect**: `LoRA List+` → `Merge LoRA+` → `Apply LoRA+` or `Apply LTX LoRA+` → your workflow
- **Weights**: after the first run, each LoRA gets a slider, starting at equal shares. Go above `1` to strengthen one, `0` to leave it out, or negative to subtract it
- **EMA merge**: smooth several checkpoints of the same training run into one, often more stable than any single checkpoint. Pick **Smooth**, **Anti-overfit** or **Balanced** presets; several presets give one LoRA each, so a single queue tries them all. Checkpoints are merged oldest first, by file date
- **Save** (off by default): choose a folder and name with **Save location...**, a precision (bf16, fp16 or fp32), and **Allow overwrite** to replace an existing file. With several presets, each gets its own file (`name_Smooth.safetensors`…). Your source LoRAs are never touched
- **Unsaved mixes** work with FBnodes' Apply nodes. Other loaders need a saved file

Works with standard LoRAs made for the same base model. Unsupported types (DoRA, LoHa, LoKr…) stop with a clear error instead of merging partially. A weighted merge grows with the LoRAs it combines; an EMA merge stays the size of one.

### Show as Text
Shows any value as text on the node and keeps it in the workflow. Handy to check what's flowing through your graph.

### Outpaint H3 Prepare / H3 Anchor Latent / Stitch

<p align="center">
  <img src="docs/images/nodes/outpaint_h3_prepare.png" alt="Outpaint H3 Prepare" width="280">
  <img src="docs/images/nodes/outpaint_h3_anchor_latent.png" alt="Outpaint H3 Anchor Latent" width="280">
  <img src="docs/images/nodes/outpaint_stitch.png" alt="Outpaint Stitch" width="280">
</p>

Outpaint with MiniMax H3 Image, alongside the core **MiniMax H3 Image Conditioning**:

1. **Load Image+** with **Pad** (or core Pad Image for Outpainting) makes the padded canvas and its mask; connect them to `canvas` and `mask` on Outpaint H3 Prepare.
2. **Outpaint H3 Prepare** gives the conditioning your picture without the gray padding (`image_1`), plus the canvas size at the **Megapixels** you choose (0 keeps the canvas's own) for its width and height.
3. **Outpaint H3 Anchor Latent** goes between the conditioning and KSampler, after any LoRAs (`model`, `positive` and the latent in; `model`, `positive`, `latent` out to KSampler at denoise 1.0, plus `mask` and `canvas` on to Outpaint Stitch). It anchors your picture in place, so the model continues it instead of zooming in or copying it.
4. **Outpaint Stitch** puts the result back on the full-size canvas with a seamless blend: your original picture stays exactly as it was, and color, tone and detail flow smoothly into the new area. **Tone match** (0 to 1) evens out color drift in the result (it needs a feather).


Inspired by [ComfyUI-H3VideoOutpaint](https://github.com/TwoAbove/ComfyUI-H3VideoOutpaint) , [ComfyUI-Aitrepreneur-Image-Tools](https://github.com/aitrepreneur/ComfyUI-Aitrepreneur-Image-Tools) , [ComfyUI-AusBoss](https://github.com/ausboss/ComfyUI-AusBoss)

## Replace with …+
Right-click a core **Load Image**, **Load Video**, **Save Image** or **Save Video** node and pick **Replace with …+**: the FBnodes version takes its place, with the same connections and your file or filename carried over.

## Installation

### ComfyUI Manager
Search for "ComfyUI-FBnodes" in ComfyUI Manager.

### Manual
```bash
cd ComfyUI/custom_nodes
git clone https://github.com/FranckyB/ComfyUI-FBnodes.git
```

## Requirements
Nothing beyond ComfyUI itself (PyAV and SciPy come with it). Optional: `color-matcher` for VACE Stitcher's color matching.

## License
GPL-3.0

## Changelog

### version 1.6.0
- **New look**: Shared with Prompt Manager and H3 RefMod Picker, on the classic canvas and in Nodes 2.0. Your old workflows still open. The full list is in [docs/README.md](docs/README.md)
- **Load Image+**: Crop, pad, rotate, scale and flip on the node, with mask painting and a full-screen preview that steps through the folder
- **Load Image+ / Video+ / Audio+**: Previous / next file buttons and keys; Trim for video (frame-exact) and audio; frame-exact video frames in Load Image+
- **Save Image+**: Review before saving, Compare wipe and grid, date and time filename tokens
- **Save Video+**: Encoding auto keeps Create Video's settings; previews already playable videos without encoding
- **Video Review** (was LTX Review): review in the originating workflow tab with a pausable timer and a `video` output
- **Outpainting**: Pad in Load Image+, and Outpaint H3 Prepare / H3 Anchor Latent / Stitch for MiniMax H3 Image (Stitch also with Qwen Image 2.1)
- **Merge LoRA+**: Combines the enabled entries from LoRA List+ into one LoRA, in memory or saved as `.safetensors`
- **If/Else Switch+** (was Switch Any Bool); **Replace with …+** on the right-click menu of core Load / Save Image and Video nodes
- **Fixes**: Get Video Components+ follows a trimmed video and re-runs when an output is linked
- **Animated Latent Preview**: video samplers show the starting noise before the first step (refine/upscale passes with partial denoise show their input latent and play its kept audio), instead of a black placeholder. The audio decode cache compares the unscaled latent with a float tolerance, so later stages reuse it across sigma shifts. Tiny VAEs pick playback frames on the GPU and copy them to the CPU as fp16; per-frame and Latent2RGB paths skip unplayed frames (~12% less preview time per step on MiniMax H3)

### version 1.4.0
- **Load Model+**: Added Load Checkpoint, Diffusion model and LoRA with filtering system.  Allowing, for example, to display only SDXL models.
- **Bug Fixes**: Multiple big fixes added over time.  Including an issue with VACE Stitcher that would fail if clip size wasn't divisible by 32

### version 1.3.1
- **LoRA List+**: Utility node for testing LoRAs, allows adding LoRAs to a list from anywhere on disk. Used with Outputlists-Combiner

### version 1.3.0
- **Crop Image+**: Added a new interactive crop node.

### version 1.2.00
- **Repath Models**  Added a new repath utility.  Allowing for 1 click repathing of all models and loras.  Uses minimal fuzzy logic to find models with different quantizations or versions.
- **Show as Text**  Added a simple Show Text node, that unlike Preview  as Text, is saved with Workflow and is maintained when switching tabs.

### version 1.1.12
- **Load Audio+**: Added a load audio node, similar to other loaders.  Has the ability to trim the In and Out point.
- **Polish**:  Tweaked the UIs of Load Image+ and Load Video+, matching tweaks that were done to Load Audio+

### version 1.1.11
- **Apply LoRA+**: Added a simple "apply LoRA Stack" node, with a strength multiplier

### version 1.1.10
- **Load Image+ Mask Support**: Added MASK output with alpha channel extraction from images
- **Mask Editor Integration**: MaskEditor now works correctly — painted masks display in the node preview with transparency
- **Fix**: Handle MaskEditor's annotated filepath format (`file.png [input]`) so masked images load properly

### version 1.1.9
- **Renamed nodes**: cleaned up internal node IDs (`SaveVideoH26x` → `SaveVideoPlus`, `PromptApplyLora` → `ApplyLoraPlus`, `BetterImageLoader` → `LoadImagePlus`). Existing workflows will use "Legacy" versions for backward compatibility.
- **Fix Save Video+ display issues**: Fixed issues found in Load Video+.

### version 1.1.8
- **Speed Improvement**: Thumbnail generation now uses server-side PyAV instead of browser-based video decoding — substantially faster, especially with many clips.
- **Improved Handling of H265 Clips**
- **Renamed nodes**: Save Video H264/H265 → **Save Video+**, Better Image Loader → **Load Image+**. Existing workflows are unaffected.
- **New node**: Added **Load Video+** — video loader with file browser, preview, and drag-drop. Outputs VIDEO for Get Video Components+.

### version 1.1.5
- **VACE Stitcher**: Added lossless `.latent` file support for clips and transitions
  - Clips with a `.latent` file alongside are loaded in latent space, avoiding lossy video decode
  - Transitions now cached as `.latent` files instead of h265 video — lossless quality
  - Memory-efficient on-demand decoding: only decode what's needed, when it's needed
  - Latent indicator (magenta dot) in clip list UI shows which clips have `.latent` files

### version 1.1.1
- Renamed node from "VACE Transition Builder" to **VACE Stitcher**
- Added Workflow example.

### version 1.1.0
- Added **VACE Stitcher** node — generates smooth AI transitions between video clips using VACE conditioning
- Added **VACE Stitcher Options** node — optional parameter overrides for the stitcher
- Credit to [__Bob__](https://civitai.com/user/__Bob__) for the [original workflow](https://civitai.com/models/2024299/wan-vace-clip-joiner-smooth-ai-video-transitions-for-wan-ltx-2-hunyuan-and-any-other-video-source)

### version 1.0.0
- Initial release
- Transferred miscellaneous from [ComfyUI-Prompt-Manager](https://github.com/FranckyB/ComfyUI-Prompt-Manager) to keep it more focused.
