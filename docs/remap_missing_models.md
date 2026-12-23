# Remap Missing Models

The magnifier button in ComfyUI's top bar. Opened a workflow made on another machine and the models show as missing? Click it, and FBnodes finds your local copies and points the nodes at them.

[Back to the main README](../README.md)

## What it does

It looks at every model selection in the open workflow. For each file you don't have at that exact path, it searches your model folders for a match and switches the node to it.

For example, the workflow asks for `wan21.safetensors`, and you keep it in a subfolder as `wan/wan21.safetensors`: the node is switched to `wan/wan21.safetensors`.

## How it finds a match

In this order:

1. **Same filename** in any subfolder, ignoring upper and lower case
2. **Same model, other precision**: fp8, fp16 and bf16 versions count as the same model
3. **Close version name**: v1.1, v1_2 and v2 style variations

## What it covers

- Checkpoints and diffusion models (unet)
- LoRAs, including rgthree's Power Lora Loader
- Text encoders (CLIP)
- VAEs, including audio VAEs
- ControlNets
- Upscale models, including latent upscalers

## Good to know

- **Ambiguous names are left alone**: if two of your files share the same name in one category, it can't tell which one you meant, so it skips that node for you to choose
- **Only the open workflow changes**: nothing is written to the workflow file. Save it if you like the result
- **Stays inside your model folders**: absolute paths and paths that try to leave the model folders are ignored
