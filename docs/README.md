# What changed in 1.6.0

A new look, shared with Prompt Manager and H3 RefMod Picker. Same colours, same switches, same buttons, same way of browsing files, on the classic canvas and in Nodes 2.0. A colour you picked yourself on a node is left alone.

Your old workflows still open. This is a big change, so if something feels off, it will get fixed.

## Load Image+

This one changed the most. The tools live under **Options**, and each tool has its own reset. The reset beside Edit clears every edit at once.

- **Crop**, with the aspect free, locked to the source, or set to a ratio. Flip horizontal or vertical. Drag a side's label to slide the crop, or press the centre button
- **Pad** for outpainting. The picture sits on a gray canvas, and the mask marks the new area, feather included. The `image` output is that canvas
- **Rotate** by dragging on the picture (hold Shift to snap) or by quarter turns. The empty corners are gray and masked. You can turn the crop with the picture
- **Scale** toward a megapixel size, or by a factor. Step keeps the result on a multiple your model likes (8 to 64)
- **Mask** painted on the preview. It joins the file's own transparency and anything a turn or a pad adds
- **Video**: the frame you see is the frame that loads, and you can play it on the node
- **Previous / next** with the arrows beside Source, or the keyboard arrows while the pointer is over the node. The big preview steps through the folder the same way
- You get the edited picture, its mask, and the file as it was loaded

## Load Video+ and Load Audio+

They browse files the same way as Load Image+, including previous / next, drag and drop, and a big preview.

- **Load Video+** trims from an in point to an out point, and both frames are kept. While you drag an edge, that exact frame is what you see. The result is a video for Get Video Components+
- **Load Audio+** trims with handles on the waveform, and playback stays inside the clip. You get the trimmed audio and its length

## Save Image+ and Save Video+

- **Save Image+** can pause so you can look before anything is written. Pick the ones to keep, then Send, or Skip, Cancel, or Requeue. If the timer runs out, everything is saved, and picking one pauses the clock. Hover the preview to wipe between your image and a Compare image. A batch can show as a grid
- **Save Video+** can leave encoding on **auto**, so a video made by Create Video keeps its own settings. If the browser can already play it, you see that file directly. The settings sit under Options

## Video Review

This used to be LTX Review. The run pauses and the clip fills the screen. Proceed continues, or the timer decides for you. Cancel and Requeue sit beside the clip. Space plays and pauses, the arrow keys step a frame, Enter proceeds. The `video` output is that review clip. Plug it into Save Video+ with Save off if you want it on the canvas. The old LTX Review Preview node is retired. Use Save Video+ instead.

## The other nodes

- **Crop Image+** has the new look too. You drag the crop in pixels, lock the aspect if you want, and see the result live
- **Clip Stitcher** and **VACE Stitcher** use one clip list. Drag to reorder, turn a clip on or off, hover to preview. In the browser, Shift-click selects a range and dragging selects as you go. Clip Stitcher can fade a clip in
- **LoRA List+** browses with that same window, and it can open its own folders
- **Seed** is the number, then Random and New, which share the width. Random is blue while it rolls each queue.
- **Show as Text**, the switches, Apply LoRA, the model loaders, Load Latent File, and VACE Stitcher Options all wear the new look. Show as Text remembers what it displayed, and you can copy it
- **Visual LoRA Picker+** picks a LoRA from its picture, in the same browser
- **If/Else Switch+** is the old Switch Any Bool, renamed. Right-click a core Load or Save Image or Video node and choose **Replace with …+** to swap in the FBnodes version

## Latent preview

The animated preview works on the classic canvas and in Nodes 2.0. Each sampler keeps its own preview. Going from a still to a clip with sound brings the picture and the speaker back. For sound, pick an audio VAE in the preview menu and load that VAE in the workflow.

## Also new

- **Outpaint H3 Prepare**, **Outpaint H3 Anchor Latent**, and **Outpaint Stitch**, starting from a padded Load Image+. Stitch also works with Qwen Image 2.1
- **Merge LoRA+** folds the enabled rows of LoRA List+ into one LoRA. You can try it in memory, or save a `.safetensors`
- **Get Video Components+** follows a trimmed video, and adds a `video_info` output
- Load LTX Latent File and LTX Review Preview are old nodes kept so existing workflows don't break. Prefer Load Latent File and Save Video+

Prompt Batcher, Get Video Components+, and If Any barely changed. Prompt Batcher still types one prompt per line.
