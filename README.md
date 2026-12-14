# ComfyUI-FBnodes

A grab bag of handy ComfyUI nodes I built for my own workflows and figured someone else might enjoy too. Video saving, universal switches, LoRA helpers, animated latent previews, Crop tool and whatever else I end up needing next.

## Appearance

**UI update in 1.6.0:** FBnodes has a refreshed look across its nodes.

FBnodes shares its appearance and file browser with Prompt Manager and H3 RefMod Picker on the classic canvas and in Nodes 2.0.

For a quick guide to the nodes, see [docs/README.md](docs/README.md).

## Canvas Tweaks

The **FBnodes > Appearance > Node appearance** preference is shared by FBnodes, Prompt Manager and H3 RefMod Picker. Choose **Midnight Harbor** (the original FB Blue), **Porcelain** (light), **Quiet Graphite**, **Ember Workshop**, or **Twilight Garden** for matching node colors and card controls. **Theme default** follows ComfyUI's colors, and the older node-color choices remain available. Changes apply across the installed packs, to existing nodes as well as new ones; manually colored node outlines are preserved. The **FB Suite** node-color swatch follows the selected appearance.

The old static **FBnodes (Square)** ComfyUI-wide theme is no longer registered. Any copy already saved in your custom palettes is left untouched; select a ComfyUI theme separately if you want to change the rest of the application.

The top menu **FBnodes > Canvas Tweaks > Fix node selection outline** places Classic canvas selection, running-node, error, drag-over and execute-button hover outlines inside the node edge instead of around it, so they do not spill onto neighboring nodes. Running, execution-error and execute-button hover outlines are 2 canvas pixels wide, validation-error outlines 5, and selection and drag-over outlines 1. It applies to all nodes, is off by default, and can be toggled back off from the same menu. The choice is saved with your ComfyUI user settings. Nodes 2.0 is unchanged.

Two other independent, off-by-default choices are **FBnodes-style controls**, which changes the shape of Classic's built-in controls and multiline text areas without changing their colors or interactions, and **Selected FBnodes colors for new nodes**, which assigns the selected FBnodes appearance's node colors to newly created uncolored Classic nodes. Theme default leaves them uncolored. Existing nodes and loaded workflows are unchanged; nodes with explicit or node-class colors keep them. New-node colors are saved in the workflow and can be changed through ComfyUI's color menu. Custom-drawn widgets keep their own appearance. Turning off the color option affects only subsequently created nodes.

## Nodes

### Save Video+
Save video with workflow metadata, date-token filenames and a player on the node. Settings sit under **Options**.

- **Encoding: auto** (default): saves with ComfyUI's own encoder, keeping the incoming video's settings from Create Video (bit depth, HDR / HDR PQ, chroma, H.264 / AV1 / ProRes). An already encoded video is copied, not re-encoded; unencoded frames get H.264, 4:2:0, CRF 16
- **Encoding: custom**: H.264 (8-bit) or H.265/HEVC (10-bit), yuv420 / yuv422 / yuv444 and CRF
- **Preview mode**: Save off writes a quick preview to temp, creating the folder if missing; a video that is already browser-playable is shown as it is, without encoding
- **Browser preview**: clips the browser cannot play get an H.264 preview copy, or a still frame with an "open in system player" button
- **Latent saving**: Optionally save the latent alongside the video for easy re-generation
- **Filename tokens**: `%date%` (26-11-22), `%time%` (14-05-09), `%yy%` `%year%` `%month%` `%day%` `%hour%` `%minute%` `%second%`, `%width%` `%height%`, `%elapsed%` (seconds the run took); the (i) beside Filename lists them

### Save Image+
Save images with date-token filenames, output/temp switching, an optional Compare image input and an optional review before saving. Settings sit under **Options**.

- **PNG**: 8-bit (default) or 16-bit, sRGB input
- **EXR**: 16-bit or 32-bit float; sRGB, HDR (HLG), or linear input. Files are stored scene-linear.
- **AVIF**: Auto, 8-bit YUV420, or 10-bit YUV420; sRGB, HDR (HLG), or HDR PQ input, with CRF quality control. Saves one still image per batch item; RGBA inputs have alpha stripped for saving and preview, without compositing.
- **Review**: the run pauses and the images fill the screen; click the ones to keep and Send (Skip, or Send with none picked, keeps none). When the timer runs out every image is saved; picking pauses it
- **Compare**: hover the preview to wipe between the image and the Compare input; a grid shows a whole batch
- **Job queue and Assets**: saved images are reported through ComfyUI's standard image output, like the built-in Save Image node. Compare images stay separate.
- **Filename tokens**: same as Save Video+
- **Metadata**: EXR, AVIF and 16-bit PNG use ComfyUI's advanced image encoders and metadata writers and require a ComfyUI version with Save Image (Advanced); 8-bit PNG remains available on older versions.
- **Preview**: The temp folder is created if missing for Save off, Review, Compare, and format previews. EXR and AVIF use separate 8-bit PNG input-tensor previews in temp. These are not color-managed HDR previews and do not alter the saved files.
- **EXR workflow import**: Drop an EXR containing `workflow` or `prompt` header metadata onto ComfyUI to restore it through the normal JSON importer. FBnodes adds this reader because the core file-drop metadata reader does not currently handle EXR.

### Load Image+:
- **Image/Video Screenshot Loading**: Image loader, based on Prompt Extractor from [Prompt Manager](https://github.com/FranckyB/ComfyUI-Prompt-Manager)
- **Input/Output Folder Switching**: Toggle between browsing your input or output folder directly from the node
- **File Browser**: Same thumbnail browser as Prompt Extractor with subfolder navigation
- **Previous / Next**: ‹ › beside Source, or ← / → with the pointer over the node
- **Video Frame Picking**: Load any frame of a video, frame-exact (the frame shown is the frame loaded); ▶ plays it on the node
- **Drag-and-Drop / Paste**: Drop or paste images or videos onto the node
- **Large Preview**: Full-screen preview; ‹ › (and ← / → on pictures) step through the folder
- **Mask Painting**: Paint masks directly in-node; they show live in the preview
- **Crop + Flip**: In-node crop with an aspect ratio that can be locked (Free, Source or a fixed ratio), exact pixel values, plus Flip X / Flip Y
- **Options**: Each tool's settings fold under Options, with a reset for the active tool; a reset beside Edit clears every edit
- **Slide and centre**: In Crop's and Pad's options, drag a row's Left · Right or Top · Bottom label to slide the crop (or the canvas) along that axis, or press its centre button
- **Pad**: Extends the picture for outpainting (the `image` output is the padded canvas) by dragging any edge outward, moving the canvas around the picture, or typing exact pixels; an aspect ratio can be locked. Same output as core Pad Image for Outpainting: the new area is gray, and the MASK marks it, fading into the picture over the feather (shown on the preview), joined with any painted mask
- **Rotate**: Any angle: drag on the picture (Shift snaps to 15°) or turn by 90°; the corners it opens are gray and masked, like padding. the crop is drawn on the turned picture, or with the turn-the-crop toggle lit, the cropped part turns
- **Scale and Step**: Scale the output to a megapixel budget or by a factor; Step snaps the output size to a multiple (8 to 64): padding takes the leftover, an unpadded side is trimmed evenly
- **Outputs**: `image` is the result with every edit applied, `mask` its mask (painted, the file's alpha, and what a turn or Pad adds), and `original` the file as loaded (shown while an edit is on)

### Load Video+
Video loader with the same file browser and UX as Load Image+, but for videos. Outputs a VIDEO type for use with **Get Video Components+**.

- **Input/Output Folder Switching**: Toggle between browsing your input or output folder
- **File Browser**: Thumbnail browser with video-first filtering and subfolder navigation
- **Previous / Next**: ‹ › beside Source, or ← / → with the pointer over the node
- **Trim**: Edit > Trim loads only frames In to Out (both included), frame-exact; the stage shows the exact edge frame while you move it
- **Large Preview**: Full-screen player; ‹ › step through the folder. Videos the browser cannot play show their first frame and open in the system player
- **Drag-and-Drop Support**: Drop video files directly onto the node
- **VIDEO Output**: Outputs a VIDEO, ready to pipe into Get Video Components+

### Load Audio+
Audio loader with the same file browser and UX as Load Image+/Video+, plus in/out trimming.

- **Input/Output Folder Switching**: Toggle between browsing your input or output folder
- **File Browser**: Thumbnail browser with audio-first filtering and subfolder navigation
- **Drag-and-Drop Support**: Drop audio files directly onto the node
- **Previous / Next**: ‹ › beside Source, or ← / → with the pointer over the node
- **Trim**: Edit > Trim shows draggable in/out handles on the waveform and In / Out fields; playback loops inside the clip
- **Outputs**: `AUDIO` (trimmed) and `duration` (seconds)

### Video Review
Review gate for 2-pass video workflows (formerly LTX Review). It pauses the run, decodes the video/audio latents into a review clip and shows it full screen; the run goes on only when you proceed (or the timeout action says so).

- **Node**: Review (on, or pass through without decoding), FPS of the review clip, Timeout (0 = wait until you decide) and what happens when it runs out (proceed or cancel)
- **VAE inputs**: `video_vae` and `audio_vae` always stay visible, including after saving or reloading. Connect both for full-resolution decoding when **Use Preview VAE** is off; leaving it on uses the latent preview instead.
- **Review screen**: the clip fills the screen; Proceed, Cancel and Requeue in the panel beside it, with a countdown you can pause. <kbd>Space</kbd> plays / pauses, <kbd>←</kbd> <kbd>→</kbd> step a frame, <kbd>Enter</kbd> proceeds
- **Outputs**: `video_latent`, `audio_latent` (unchanged) and `video`: the review clip. Plug it into **Save Video+** with Save off to show it on the canvas (no re-encode). It is a quick H.264 copy, so save final videos from the latents. Nothing comes out of `video` when Review is off.

LTX Review Preview is now legacy: use Save Video+ on the `video` output instead.

### Load Checkpoint+
Checkpoint loader with a searchable, grouped dropdown designed for large model libraries.

- **Text filter**: Supports comma-separated terms (example: `sdxl, anime`)
- **AND matching**: All typed terms must match in model name or path
- **Grouped list UI**: Each folder appears once, with its own models alphabetically before its subfolders
- **Clean labels**: Hides common extensions in the dropdown display (`.safetensors`, `.ckpt`, `.pt`, `.bin`, `.pth`)
- **Safe header selection**: Selecting a section header auto-selects the first model in that section
- **Real path output**: Node still passes the real Comfy model path internally
- **Outputs**: `MODEL`, `CLIP`, `VAE`, `ckpt_name` (COMBO)

### Load Diffusion Model+
Diffusion/UNET loader with the same searchable grouped dropdown UX as Load Checkpoint+.

- **Text filter**: Supports comma-separated terms (example: `flux, fp8, wan, low`)
- **AND matching**: All typed terms must match in model name or path
- **Grouped list UI**: Each folder appears once, with its own models alphabetically before its subfolders
- **Clean labels**: Hides common extensions in the dropdown display (`.safetensors`, `.ckpt`, `.pt`, `.bin`, `.pth`)
- **Safe header selection**: Selecting a section header auto-selects the first model in that section
- **Real path output**: Node still passes the real Comfy model path internally
- **Outputs**: `MODEL`, `unet_name` (COMBO)

### Load LoRA+
LoRA loader/applier with the same searchable grouped dropdown UX as the other Load Model+ nodes.

- **Text filter**: Supports comma-separated terms (example: `ltx, turbo`)
- **AND matching**: All typed terms must match in LoRA name or path
- **Grouped list UI**: Each folder appears once, with its own models alphabetically before its subfolders
- **Clean labels**: Hides common extensions in the dropdown display (`.safetensors`, `.ckpt`, `.pt`, `.bin`, `.pth`)
- **Apply strength**: `strength_model` controls how strongly the selected LoRA is applied to connected `MODEL`
- **Selector mode**: Works without a connected model and still outputs selected `lora_name` for downstream nodes
- **Real path output**: Node still resolves and uses the real Comfy LoRA path internally when applying
- **Outputs**: `model`, `lora_name` (COMBO)

### Visual LoRA Picker+
Pick LoRAs by thumbnail image instead of scrolling through filenames.

- **Image browser**: Opens a thumbnail file browser pointing at your LoRA folder; shows matching images (`webp`, `jpg`, `png`) that share the same path/name as the LoRA
- **Previous / Next**: ‹ › beside LoRA, or ← / → with the pointer over the node, cycle through the current folder
- **LoRA resolution**: Selecting an image resolves the corresponding `.safetensors` LoRA automatically
- **Stack friendly**: Accepts an incoming `LORA_STACK` and appends the picked LoRA, or returns a single-entry stack
- **Numeric strength**: Quick numeric input sets both model and clip strength
- **Outputs**: `LORA_STACK` containing the picked `(path, model_strength, clip_strength)` tuple

### Crop Image+
Interactive crop node with draggable crop box, optional aspect-ratio lock, and live preview.

- **Interactive crop UI**: Drag the crop box and handles directly in-node
- **Aspect ratio lock**: Includes ratio presets with landscape toggle
- **Auto reset on new image**: New input image resets crop to full frame and ratio to `None`
- **Dual output**: Crops both IMAGE and MASK outputs together

### Clip Stitcher
Merge multiple video clips into one with optional cross-dissolve transitions. Pure blending, no generation.

- **File browser**: Multi-select clips from input/output or anywhere on disk; remembers last browsed folder
- **Multi-selection**: Shift-click to select a visible range; click and drag across files to select them (or deselect them when starting on a selected file)
- **Reorderable clip list**: Drag-to-reorder, enable/disable individual clips, hover to preview
- **Clip duration**: Force fixed segment lengths — useful when source clips vary in length. Clip 0 plays `0 → clip_duration`; each later clip overlaps the previous by `blend_duration` (e.g. 5s duration + 1s blend = segments start at 0, 4, 9, 14…). Short clips are padded with black
- **Blend duration**: Seconds of cross-dissolve between clips (0 = hard cut). Audio is crossfaded to match
- **Output**: 10-bit VIDEO via ComfyUI's CreateVideo

### Crop Audio+
Trim an incoming AUDIO connection between in/out points. Kept for older workflows: use the core **Trim Audio Duration** node, or the Trim switch on Load Audio+ / Load Video+ for files.

- **Inputs**: `audio`, `in_point`, `out_point` (seconds; 0 = full length)
- **Outputs**: `audio` (trimmed), `duration` (trimmed length in seconds)


### VACE Stitcher
Generate smooth AI-powered transitions between video clips using VACE conditioning and 2-stage sampling with a single node featuring a built-in clip browser, drag-to-reorder list, and cached .latent transitions for resumability.

- **File browser modal**: Browse input/output folders, multi-select clips, subfolder navigation
- **Multi-selection**: Shift-click to select a visible range; click and drag across files to select them (or deselect them when starting on a selected file)
- **Reorderable clip list**: Drag-to-reorder, enable/disable individual clips, hover thumbnails
- **2-stage sampling**: High-noise + low-noise models for quality transitions
- **Pixel-space stitching**: Crossfade with easing curves, optional color matching
- **Lossless latent support**: Load `.latent` clips directly — skips lossy video decode, with memory-efficient on-demand decoding
- **Cached transitions**: Transitions cached as lossless `.latent` files — skip already-generated pairs on re-run
- **Options node**: Connect a separate "VACE Stitcher Options" node to tune all parameters, or use sensible defaults

Inspired by [__Bob__](https://civitai.com/user/__Bob__)'s [Wan VACE Clip Joiner workflow](https://civitai.com/models/2024299/wan-vace-clip-joiner-smooth-ai-video-transitions-for-wan-ltx-2-hunyuan-and-any-other-video-source) on CivitAI.

[![VACE Stitcher](docs/vace_stitcher.png)](docs/vace_stitcher.png)

<details>
<summary><strong>How to use VACE Stitcher</strong></summary>

An example workflow can be found ....  If starting from scratch here are some basic instructions.

#### Required Models

You need **both** the high-noise and low-noise Wan 2.2 VACE models. Choose one format:

**bf16 or fp8** (from Comfy-Org):
- [`wan2.2_vace_i2v_high_noise_14B-*.safetensors`](https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/tree/main/split_files/diffusion_models)

or **GGUF** (from QuantStack):
- [`Wan2.2-VACE-Fun-A14B-*.gguf`](https://huggingface.co/QuantStack/Wan2.2-VACE-Fun-A14B-GGUF/tree/main) (high + low noise variants)

Place models in `/models/diffusion_models/` or `/models/unet` if GGUF

#### Tips

- Use a Wan 2.2 i2v‑distilled LoRA to lower the required step count.
- **Lossless clips**: Save your source clips with **Save Video+** using the "Save Latent" option. VACE Stitcher will automatically detect and use the `.latent` file for lossless quality — no video decode needed. A magenta dot in the clip list indicates which clips have a latent available. For now only Wan latents are supported.
- **First run** generates and caches all transitions. Subsequent runs skip cached pairs.
- **Delete Transitions** clears the cache so you can regenerate with different settings.
- Without an **Options** node connected, the seed is random each run — just delete transitions and re-queue for a new result.
- Connect a **VACE Stitcher Options** node to control context/replace frames, steps, sampler, crossfade, color matching, and more. Color matching needs the optional `color-matcher` package (`pip install color-matcher`); without it, it is skipped with a warning.
- Disable clips in the list (uncheck) to skip them without removing.

</details>

### Load Latent File
Load a `.latent` file saved by Save Video+, LTX audio/video latents included (Load LTX Latent File is now legacy). Companion node for video+latent workflows.

### Get Video Components+
Memory-efficient video inspector/extractor for VIDEO inputs.

- Metadata-first by default (does not decode frames/audio/latent unless those outputs are connected)
- Internal chunked frame decoding uses a fixed chunk size of 128 to reduce memory needs.
- Outputs: `images`, `audio`, `fps`, `filepath`, `latent`, `width`, `height`, `frame_count`, `duration`, `video_info`
- Automatically loads matching `.latent` file if one exists beside the video

### Audio Mono to Stereo
Convert mono audio to stereo by duplicating the channel. Useful for video models that output mono audio.

### Switch Any
Universal switch with up to 10 named inputs. True lazy evaluation — only the selected input is evaluated. Other inputs are completely ignored by ComfyUI, with zero performance cost from inactive branches.

- Custom names via comma/semicolon-separated list
- Dynamic input count (1-10)
- Names display on input slots

### If/Else Switch+
Boolean switch — passes through `on_true` or `on_false` based on a condition toggle. Only the active branch is evaluated. Like the core If/Else Switch, plus a `bool` output passing the condition on.

- Uses a normal boolean `condition` input

### Seed+
Outputs an integer seed with controls for choosing and randomizing it.

- Existing nodes keep their saved size and can be resized smaller
- **Random** (the die) picks a new seed before each queue and turns blue when enabled. **New** picks a seed immediately. The field shows the seed that ran
- A linked seed wins, and both buttons go idle
- Saved images and the field show the same seed

### If Any
Returns a boolean based on whether an optional any-type input is truthy.

- Accepts any connected value on `value`
- Returns `false` for disconnected input, `None`, empty values, and `0`
- Returns `true` for truthy connected values
- Useful for checking whether an image, latent, text, or other value is present

### Apply LoRA+
Apply a LORA_STACK (list of LoRA tuples) to a model and optional CLIP. Works with Prompt Manager Advanced's LoRA stack output.

- **H3 AdaLN** (MiniMax-H3): when a LoRA and the checkpoint differ in form (dense / full vs pruned / curve), ComfyUI skips the LoRA's `adaln_proj` layers with ~51 `ERROR lora` lines. Turn this on to rebase them onto the checkpoint's form so they apply. The basis comes from an H3 checkpoint of the other form in `models/diffusion_models` (or an `h3_silu_temb_grid.safetensors`), cached in `models/h3_adaln`; without one, the layers are dropped quietly. Adapted from [ComfyUI-PlagueKind-Nodes](https://github.com/PlagueKind/ComfyUI-PlagueKind-Nodes)' H3 AdaLN LoRA Fix (MIT, see `py/h3_adaln/LICENSE`).

### LoRA List+
Build a reorderable, toggleable list of LoRAs for quick testing workflows.

- Browse folders and add `.safetensors` files from disk
- Double-click a LoRA in the browser to add it and any other selected LoRAs immediately, without pressing the add button
- Shift-click in the browser to select a visible range; click and drag across files to select them (or deselect them when starting on a selected file)
- Enable/disable individual LoRAs and drag to reorder
- Outputs enabled entries as newline-separated full paths
- Also outputs `basenames` (filename-only, extension removed), one per line

### Merge LoRA+
Combine the enabled entries from **LoRA List+** into one in-memory LoRA, optionally saving it to disk.

- Connect `LoRA List+ (loras)` -> `Merge LoRA+ (loras)` -> `Apply LoRA+ (lora_stack)` or `Apply LTX LoRA+ (lora_stack)` -> your generation workflow. No MODEL or CLIP input is needed on the merge node.
- The first run merges immediately and displays one weight scrub per LoRA. Defaults are equal shares: two LoRAs get `0.5` each, four get `0.25` each.
- Weights range from `-1` to `2`; values above `1` strengthen a LoRA, `0` excludes it, and negative values subtract its contribution. Edited weights stay with their file paths across list changes. Unedited/new entries use `1 / list count`; manual edits are not renormalized.
- Turn on **EMA merge** to merge at least two checkpoints of the same training run instead of using per-LoRA weights. It applies Musubi-Trainer's post-hoc EMA directly to corresponding tensors in memory. Choose **sigma_rel** (power-function EMA, default `0.2`), **beta** (constant decay, default `0.9`), or **beta + beta2** (linear decay interpolation, defaults `0.9` to `0.95`). `sigma_rel` is limited to `0.0001–0.288675`; beta values are `0–1`. Preview and optional saving work the same way as for a weighted merge.
- Choose an EMA mode (**sigma**, **beta**, or **interp.** for beta to beta2) and select any number of **Smooth**, **Anti-overfit**, and **Balanced** presets. Each selected preset produces a separate in-memory LoRA in selection order, so downstream nodes process one generation per preset. The most recently selected preset controls the displayed, locked sliders; deselect all to edit them manually. When saving with presets selected, one file per preset is written as `name_Smooth.safetensors`, `name_Anti-overfit.safetensors`, etc.; without presets, the chosen filename is used unchanged. Existing files still require **Allow overwrite**. If a batch write fails after another file was written, that file remains on disk.
- The output uses ComfyUI's list mapping, not a single image tensor batch: a sampler with batch size 1 produces one image per preset. Larger image batches or other list inputs can produce more images; downstream list-aware nodes may handle lists differently.
- Preset values (sigma_rel; beta; beta + beta2) are **Smooth** `0.25; 0.95; 0.95, 0.98`, **Anti-overfit** `0.15; 0.80; 0.80, 0.90`, and **Balanced** `0.20; 0.90; 0.90, 0.95`. The beta and sigma_rel values follow Musubi's recommended starting points; the interpolated pairs are trainer presets. Disconnect linked EMA controls before changing presets.
- EMA sorts by file modification time, oldest first; the order in LoRA List+ does not determine the merge order. Times must be distinct; if every filename contains a `step` number, those numbers must increase in that order. Copying files can change timestamps, so verify their order before merging. Duplicate files, mismatched tensor keys/shapes or alpha values, nonfinite tensors and conflicting step order are errors. Non-floating tensors retain their first-checkpoint values, as in Musubi. When saved, the file metadata records the actual merge order.
- **Save** is off by default: no temporary LoRA file is needed for testing. **Save location...** opens the shared browser to choose a folder and type a filename; it only chooses the destination.
- With **Save** on, executing the node writes `.safetensors` even without an output connected. Choose bf16, fp16 or fp32 (default); **Allow overwrite** is off by default. Source LoRAs are never overwritten. The selected destination is shown in a read-only text box.
- The default weighted mode uses exact weighted rank concatenation, including alpha/rank scaling, rather than averaging factors independently. Its merged rank/file size grows with the sum of source ranks. EMA instead averages individual checkpoint factors and does not increase rank; its result is not equivalent to a weighted sum of LoRA deltas. In-memory floating-point weights stay float32; reduced save precision can introduce rounding.
- Weighted mode supports standard paired LoRA factors, including common Kohya, Diffusers and PEFT naming forms and compatible convolution factors. Use LoRAs targeting the same base model with consistent module names. DoRA, LoHa, LoKr, mid/Tucker factors, reshape/control adapters and other unsupported keys fail explicitly rather than being silently dropped. EMA requires identical raw checkpoint keys and relies on the Apply node's ComfyUI loader to support the resulting adapter format.
- The direct in-memory output is supported by FBnodes' Apply nodes. Third-party loaders that require a filename must use the saved file instead.

### Show as Text
Display any input as text in-node, with values persisted in the workflow.

- Accepts any input type (`*`) and converts values to string internally
- Useful for inspecting intermediate values without extra conversion nodes
- Persists displayed text across workflow reloads and tab switching

### Outpaint H3 Prepare / H3 Anchor Latent / Stitch
Outpaint with MiniMax H3 Image next to the core **MiniMax H3 Image Conditioning**, which stays as it is:

1. **Load Image+** with **Pad** (or core Pad Image for Outpainting) makes the padded canvas (its `image` output) and the `mask`; they go to the `canvas` and `mask` inputs of Outpaint H3 Prepare, which passes them on to the next two.
2. **Outpaint H3 Prepare** cuts the picture out of the canvas for the conditioning's `image_1`, so the model never sees the gray, and gives the canvas's `width` and `height` at the **Megapixels** you set (0 keeps the canvas's own) for the conditioning's width and height.
3. **Outpaint H3 Anchor Latent** sits between the conditioning and KSampler, on the model path after any LoRAs (`model`, `positive` and the conditioning's latent in; `model`, `positive`, `latent` out to KSampler, denoise 1.0, and `mask`, `canvas` on to Outpaint Stitch). The canvas is VAE-encoded at the latent's resolution (keeping the canvas's aspect) with the pad mask as noise mask. With MiniMax H3 Image, Picture 1's reference also becomes the picture alone, placed where it sits on the canvas, so the model continues it instead of zooming or copying it.
4. **Outpaint Stitch** takes the decoded image and puts it back on the canvas at full size with AusBoss's **blend in** seam: colour, tone and detail hand over from the result to your picture across its edge, and deeper in, the picture is yours bit for bit. **Tone match** (0 to 1) takes the result's tone drift off first, read from the strip of your picture the model repainted (it needs a feather).

**Qwen Image 2.1** needs only Load Image+ and Outpaint Stitch, with the Qwen Image 2.1 outpaint LoRA: Load Image+'s `image` (Pad on: the padded canvas) is `image_1` of Text Encode Qwen Image 2.1 (VAE connected, `resolution` about 1024 or more), whose positive, negative and latent go straight to KSampler (denoise 1.0); the decoded image, Load Image+'s `mask` and its `image` (to Stitch's `canvas`) go to Outpaint Stitch (Tone match 1). Qwen places a canvas-sized reference on the output grid by itself, and the LoRA paints the gray.

Inspired by [ComfyUI-H3VideoOutpaint](https://github.com/TwoAbove/ComfyUI-H3VideoOutpaint) and the Outpaint Anchor / Prepare of [ComfyUI-Aitrepreneur-Image-Tools](https://github.com/aitrepreneur/ComfyUI-Aitrepreneur-Image-Tools) (MIT); the seam and Tone match are adapted from [ComfyUI-AusBoss](https://github.com/ausboss/ComfyUI-AusBoss)' Stitch Inpaint (MIT, see `py/blend_in/LICENSE`).

## Replace with …+
Right-click a core **Load Image**, **Load Video**, **Save Image** or **Save Video** node and pick **Replace with …+**: the FBnodes version takes its place with the same links, and the loaded file (or a filename prefix you changed) carried over.

## Missing Model Remap Tool
Adds a top-bar button in ComfyUI: **Remap Missing Models**.

When clicked, it scans the current graph and tries to remap missing model-like widget values.

Matching order:
1. Exact basename match (case-insensitive)
2. Precision-token equivalent fallback (fp8/fp16/bf16)
3. Version variations (v1.1, v1_2, v2)

Example:
- workflow value: `wan21.safetensors`
- local file exists as: `wan/wan21.safetensors`
- tool remaps node widget to: `wan/wan21.safetensors`

Supported categories in v1:
- checkpoints/unet
- loras
- text encoders/clip
- vae (including audio-vae related widget keys)
- controlnet
- upscale models (including latent upscale related widget keys)
- Power Lora Loader (rgthree)

Rules and limits:
- Exact filename match first (case-insensitive)
- If exact fails, tries precision-token equivalents (fp8/fp16/bf16)
- If duplicate basenames exist in a category, result is marked ambiguous and skipped
- Updates only the current in-memory graph (no workflow file overwrite)
- Rejects unsafe values (absolute paths or traversal-like paths)

## Animated Latent Preview
Provides live sampler previews for video (Wan, LTX, MiniMax), audio and image models (including Krea2 and MOSS Image). Compatible with VideoHelperSuite — automatically defers if VHS is installed.

**At a glance**

- **Small memory footprint**: video previews use tiny preview VAEs, decode only a short leading window at a capped resolution, and keep decoded frames on the CPU. Unchanged audio is reused between samplers instead of being decoded again. If a preview runs out of GPU memory, it reduces its decode size or skips that preview update; it does not abort sampling.
- **Pause for faster generation**: clicking a video or audio preview pauses it. While paused, FBnodes skips video/audio preview decoding and transmission, so sampling continues with less preview overhead. Muting skips audio decoding and audio/video clip encoding. The pause applies to video/audio previews across samplers and runs until you click to resume.
- **Image previews at full speed**: images ignore video/audio pause, seconds, resolution and frame-rate limits. They decode at full size on every step, without a black placeholder or pause overlay.
- **Clear status**: a new run clears old video previews. Standard samplers show a blank area matching the input latent's aspect ratio before the first sampling step, including when paused; other samplers show it on their first preview callback. A rotating icon indicates that a fresh preview or sound is being prepared.
- **Preview-method warning**: if ComfyUI's **Live preview method** is **None** or **Latent2RGB**, the menu shows a yellow warning and badges its icon. Choose **TAESD** or **Auto** in **Settings > Execution > Live preview method** for fast-VAE, true-color previews.
- **Automatic preview VAEs**: missing default MiniMax, LTX, Krea2 and MOSS Image preview VAEs are downloaded to `vae_approx` on first use.

Pausing or muting only affects previews. It does not pause sampling or prevent Video Review from receiving a clip it needs. The memory and speed savings depend on your model, resolution and hardware.

### Details

The preview shows a configurable leading slice of the video, re-decoded every sampling step so you watch that segment progressively sharpen as denoising progresses.

Seconds are capped at the available clip length. MiniMax uses its native 17-frame/5-latent timing grid, and playback preserves the selected duration even if a tiny VAE produces fewer frames. Changes to seconds or frame rate take effect on the next sampling step.

The preview menu's seconds, resolution and frame-rate limits apply **only to video**. Image models (including Krea2 and MOSS Image) decode at the full latent size on every sampling step, without frame-rate throttling or dropping images from the batch. Image batches cycle independently of the video frame-rate setting, stopping on sampler handoff or when the run ends.

The menu has independent **Images**, **Video** and **Audio** toggles. Turning off Video no longer disables image previews; Images defaults to on, including for older workflows.

Video resolution uses **Max / 1024 / 512 / 256** (default 512). The selected size caps the displayed long side. Tiny VAEs decode up to 50% larger first (768 for a 512 preview), without upscaling the original latent, then downsample the decoded pixels for better detail. This uses more decoding memory; Max still decodes at full size without resizing. Existing custom resolutions are preserved until you choose a preset. Image previews remain full-size.

**Pause** skips video/audio sampler-preview decoding and transmission; **mute** skips audio decoding and audio/video MP4 encoding while video previews continue. Image previews are unaffected. The last preview stays available, and resume/unmute refreshes on the next sampling callback. Previously loaded sound can play immediately; without it, unmuting waits for the next callback and decode. These controls do not stop sampling or prevent a clip required by Video Review from being generated.

A user pause applies to video/audio previews across samplers and remains active across new runs until you click a video/audio preview to resume (or reload the browser). Automatic pauses during sampler handoffs and Video Review do not override that choice.

At the start of a new run, old video previews are cleared. Standard video samplers show the sampler's starting noise before the first sampling step, decoded from the same leading preview window, so the preview is visibly running right away. Image-to-video keeps its fixed frames visible in that noise. A partial-denoise pass over an existing latent (an upscale or refine stage) shows that input latent instead, because sigma shifts make its real starting point almost pure noise. Its soundtrack plays from the start too when the pass refines it or masks it as kept, reusing the previous stage's audio decode when the sound is unchanged (compared without the stage's audio scale). When paused, or if that decode fails, they open a blank preview area using the input latent's aspect ratio instead; other sampler paths open it at their first preview callback. Paused audio-only previews also show the pause mark and can be clicked to resume. Existing previews remain available across sampler stages within the same run. Image samplers display their first image without a placeholder or pause controls.

The initial unknown-size black frame is square, with no workflow-based ratio guesses. It updates to the actual latent's spatial aspect ratio without decoding. An unpaused empty preview shows a continuously rotating refresh icon until content arrives.

Resuming video during sampling shows a rotating refresh icon until a newly received frame or clip is displayed, even while the cached preview continues playing. Replaying cached frames does not clear it. Resuming a cached video after the run has finished needs no refresh indicator. Unmuting without cached audio also shows the icon; when video is already visible, waiting for audio replaces the speaker icon instead of covering the picture.

Unchanged audio is reused across samplers within the same generation using an exact comparison of the selected audio-latent window. A single CPU cache holds the comparison snapshot and waveform, with no cached GPU tensors; changes to the latent, selected VAE, audio scaling or window trigger decoding again. A new generation clears the cache. Audio is sliced to the requested window and first batch item before cloning, and video tiny-VAE latents are downscaled before cloning.

Decoded tiny-VAE video frames stay on the CPU instead of accumulating on the GPU. If the larger temporal decode runs out of memory, that sampler returns to the selected display-size decode budget, with a warning. Its fallback clones only one latent frame at a time; the next callback can retry temporal decoding at the reduced size. If that also fails, subsequent callbacks use per-frame previews without repeatedly attempting the failed bulk decode. Changing the resolution retries the larger decode. If even a single-frame sampler preview cannot fit, that update is skipped with a warning rather than stopping sampling. Full Video Review decoding remains separate; lowering video resolution to 512 or 256 can help when GPU memory is nearly exhausted.

Enable in ComfyUI Settings: **FBnodes > Video Sampling > Animated Latent Preview**

ComfyUI's **Settings > Execution > Live preview method** must also allow previews. The menu shows a yellow warning and an exclamation badge when previews are disabled (with a ghosted icon) or Latent2RGB is selected. Choose **TAESD** or **Auto** for fast-VAE, true-color previews; Latent2RGB remains supported as a faster, lower-quality alternative. The warning respects the UI's live preview method override and the server's startup default.

Audio/video sampler callbacks keep their own preview state, including when multiple samplers are prepared before execution. Switching from a still preview to a sound clip restores video playback and the speaker control. Audio previews require selecting an audio VAE in the preview menu and loading that VAE in the workflow. If that VAE is not available on the first step, the preview retries on later steps instead of disabling audio for the entire sampler.

### True-color preview injection (MiniMax / LTX / Krea2 / MOSS Image)
ComfyUI's latent previewer doesn't have a TAESD decoder mapped for some models, so they fall back to the lower-quality Latent2RGB approximation. FBnodes injects TAESD support for those models so they show true-color previews. You can toggle each model's injection or set a custom TAESD filename in ComfyUI Settings: **FBnodes > Preview Injection**

Missing default preview VAEs download automatically into the first configured `vae_approx` folder when that model's preview is first used with injection enabled and ComfyUI's **TAESD** or **Auto** preview method. Existing files in `vae_approx` or `vae` are reused; custom filenames are never downloaded or replaced. Downloads use pinned model revisions, verify SHA-256 checksums, and publish the file only after completion. The first preview may pause briefly while downloading.

For offline installation, download the file for each model you use and place it in `ComfyUI/models/vae_approx/`:

- **MiniMax H3** — [taeh3.safetensors](https://huggingface.co/Kijai/MiniMax-H3-TAE/tree/main/vae_approx)
- **LTX** — [taeltx2_3.safetensors](https://huggingface.co/Kijai/LTX2.3_comfy/tree/main/vae)
- **Krea2** — [TAE_Krea2_AcademiaSD.safetensors](https://huggingface.co/AcademiaSD/TAE-Krea-2)
- **MOSS Image** — [taef2.safetensors](https://huggingface.co/madebyollin/taef2), the FLUX.2-compatible tiny autoencoder. MOSS uses FLUX.2's packed latent format; its preview injection leaves other FLUX.2 models unchanged.

If a download fails, that model keeps the standard preview and the error and manual download link are printed to the console. Install the file manually or restart ComfyUI to retry; failed downloads are not retried on every sampling step.

For Krea2 image previews, enable **Display animated or subgraph previews when sampling** and use ComfyUI's **TAESD** or **Auto** preview method. Under **FBnodes > Preview Injection**, leave **Krea2 TAESD filename** blank for the default, or enter another compatible checkpoint's filename (including any subfolder under `models/vae_approx`). Krea2 injection does not change Wan previews. Restart ComfyUI after installing this extension update.

For MOSS Image, choose **Default (taef2)** in the preview menu, or select a compatible TAEF2 full checkpoint or decoder-only checkpoint. **Off** disables FBnodes' MOSS-specific decoder override while preserving ComfyUI's standard preview method.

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
- **Video Review** (was LTX Review): full-screen review with a pausable timer; outputs the review clip as `video` (review_path removed)
- **Outpainting**: Pad in Load Image+, and Outpaint H3 Prepare / H3 Anchor Latent / Stitch for MiniMax H3 Image (Stitch also with Qwen Image 2.1)
- **Merge LoRA+**: Combines the enabled entries from LoRA List+ into one LoRA, in memory or saved as `.safetensors`
- **If/Else Switch+** (was Switch Any Bool); **Replace with …+** on the right-click menu of core Load / Save Image and Video nodes
- **Legacy**: Load LTX Latent File (use Load Latent File), LTX Review Preview (use Save Video+)
- **Fixes**: Get Video Components+ follows a trimmed video and re-runs when an output is linked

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
