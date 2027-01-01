# Node guide

FBnodes shares its appearance and file browser with Prompt Manager and H3 RefMod Picker on the classic canvas and in Nodes 2.0. A colour you picked yourself on a node is left alone.

## Load Image+

Each tools has options under the **Options** menu, and each tool has its own reset. The reset beside Edit clears every edit at once.

- **Crop**, with the aspect free, locked to the source, or set to a ratio. Flip horizontal or vertical. Drag a side's label to slide the crop, or press the centre button
- **Pad** for outpainting. The picture sits on a gray canvas, and the mask marks the new area, feather included. The `image` output is that canvas
- **Rotate** by dragging on the picture (hold Shift to snap) or by quarter turns. The empty corners are gray and masked. You can turn the crop with the picture
- **Scale** toward a megapixel size, or by a factor. Step keeps the result on a multiple your model likes (8 to 64)
- **Mask** painted on the preview. It joins the file's own transparency and anything a turn or a pad adds
- **Video**: the frame you see is the frame that loads, and you can play it on the node
- **Previous / next** with the arrows beside Source, or the keyboard arrows while the pointer is over the node. The big preview steps through the folder the same way
- The browser offers **Back**, **(none)**, and **(blank)** tiles for navigating up, clearing the source, or choosing the existing blank source
- You get the edited picture, its mask, and the file as it was loaded

## Load Video+ and Load Audio+

They browse files the same way as Load Image+, including previous / next, drag and drop, and a big preview.

- **Load Video+** trims from an in point to an out point, and both frames are kept. While you drag an edge, that exact frame is what you see. The result is a video for Get Video Components+
- **Load Audio+** trims with handles on the waveform, and playback stays inside the clip. You get the trimmed audio and its length

## Save Image+ and Save Video+

- **Save Image+** can pause so you can look before anything is written. Pick the ones to keep, then Send, or Skip, Cancel, or Requeue. If the timer runs out, everything is saved, and picking one pauses the clock. Hover the preview to wipe between your image and a Compare image. A batch can show as a grid
- **Save Video+** can leave encoding on **auto**, so a video made by Create Video keeps its own settings. If the browser can already play it, you see that file directly. The settings sit under Options
- **Save Latent+** saves the latent, Prompt Manager recipe and references for a later pass. Type a name or connect `filename` from Save Video+. Use **Load Latent+** and **Get Latent Components+** to unpack it
- **MiniMax H3 Upscaler+** goes between Load Latent+ and Save Video+. Automatic reads the saved recipe and references. Switch to Manual to change conditioning or supply replacements. The source audio stays intact

## Video Review

The run pauses and the clip fills the screen. Proceed continues, or the timer decides for you. Cancel and Requeue sit beside the clip. The `video` output is that review clip. Plug it into Save Video+ with Save off if you want it on the canvas. For older workflows, Video Review was named LTX Review; use Save Video+ instead of the legacy LTX Review Preview node.

## The other nodes

- **Crop Image+** lets you drag the crop in pixels, lock the aspect if you want, and see the result live
- **Clip Stitcher** and **VACE Stitcher** have a clip list. Drag to reorder, turn a clip on or off, hover to preview. In the browser, Shift-click selects a range and dragging selects as you go. Clip Stitcher can fade a clip in
- **LoRA List+** uses the same browser and can open its own folders
- **Seed+** lets you enter a seed, pick a new one immediately, or randomize it each queue
- **Show as Text** remembers what it displayed, and you can copy it
- **Visual LoRA Picker+** picks a LoRA from its picture, in the same browser; use ‹ › or the arrow keys to step through the folder
- **If/Else Switch+** is the old Switch Any Bool, renamed. Right-click a core Load or Save Image or Video node and choose **Replace with …+** to swap in the FBnodes version

## Toolbar tools

FBnodes also adds two buttons to ComfyUI's top bar:

- **Animated Latent Preview** (film strip) shows a looping clip of your video, with sound, while it renders. It works on the classic canvas and in Nodes 2.0. See [latent_preview.md](latent_preview.md)
- **Remap Missing Models** (magnifier) points a workflow's missing models at your local copies. See [remap_missing_models.md](remap_missing_models.md)

## More tools

- **Outpaint H3 Prepare**, **Outpaint H3 Anchor Latent**, and **Outpaint Stitch**, starting from a padded Load Image+. Stitch also works with Qwen Image 2.1
- **Merge LoRA+** folds the enabled rows of LoRA List+ into one LoRA. You can try it in memory, or save a `.safetensors`
- **Get Video Components+** extracts components and metadata from a video, including a `video_info` output
- Load LTX Latent File and LTX Review Preview are old nodes kept so existing workflows don't break. Prefer Load Latent+ and Save Video+

**Prompt Batcher** accepts one prompt per line and then sends each as a batch.
