"""On-disk H3 takes and pass planning. The clip list always stays in edit order."""

from graphlib import CycleError, TopologicalSorter
import hashlib
import json
from pathlib import Path
import re
import tempfile
import threading


def project_dir(output, name):
    name = name.strip()
    if not name or name in (".", "..") or re.search(r'[<>:"/\\|?*\x00-\x1f]', name):
        raise ValueError("Enter a project name without folder separators.")
    return inside(Path(output).resolve(), "H3 Upscales", name)


def inside(root, *parts):
    path = root.joinpath(*parts)
    if path.resolve() != path or not path.is_relative_to(root):
        raise ValueError("Batch output must stay inside the project folder without symlinks.")
    return path


PRESET_FILE = "project.json"
_PROJECT_LOCK = threading.Lock()


def list_projects(output):
    root = inside(Path(output).resolve(), "H3 Upscales")
    if not root.is_dir():
        return []
    projects = []
    for folder in root.iterdir():
        if folder.is_symlink() or not folder.is_dir():
            continue
        try:
            if project_dir(output, folder.name) != folder:
                continue
            preset = inside(folder, PRESET_FILE)
        except ValueError:
            continue
        projects.append({"name": folder.name, "has_preset": preset.is_file()})
    return sorted(projects, key=lambda project: project["name"].casefold())


def _validate_preset(preset, fields):
    if not isinstance(preset, dict) or preset.get("version") != 1:
        raise ValueError("Unsupported H3 project preset version.")
    settings, clips = preset.get("settings"), preset.get("clips")
    # Projects saved before workflow attachment stay opted out.
    if isinstance(settings, dict) and "attach_workflow" in fields:
        settings = {"attach_workflow": False, **settings}
    if not isinstance(settings, dict) or settings.keys() != fields.keys():
        raise ValueError("The project preset does not match the batch settings.")
    for key, spec in fields.items():
        kind, options = spec[0], spec[1] if len(spec) > 1 else {}
        value = settings[key]
        if kind == "BOOLEAN":
            valid = type(value) is bool
        elif kind in ("INT", "FLOAT"):
            valid = (type(value) in (int, float) and (kind != "INT" or type(value) is int)
                     and options["min"] <= value <= options["max"])
        else:
            # Preserve filenames even when the project is opened on a different machine.
            valid = isinstance(value, str) and bool(value) and len(value) <= 4096
            if key in ("run_mode", "stitch_quality", "upscale_method", "sampler_name", "scheduler"):
                valid = valid and value in kind and value != "Stitch only"
        if not valid:
            raise ValueError(f"Invalid project setting {key}.")
    if not isinstance(clips, list):
        raise ValueError("Invalid project clip list.")
    for clip in clips:
        if (not isinstance(clip, dict) or set(clip) != {"file", "source", "enabled"}
                or not isinstance(clip["file"], str) or not clip["file"].lower().endswith(".latent")
                or clip["source"] not in ("input", "output", "custom")
                or type(clip["enabled"]) is not bool):
            raise ValueError("Invalid project clip.")
    return {"version": 1, "settings": settings, "clips": clips}


def read_project(output, name, fields):
    folder = project_dir(output, name)
    path = inside(folder, PRESET_FILE)
    result = {"name": folder.name, "exists": folder.is_dir(), "revision": None, "preset": None}
    if path.exists():
        if not path.is_file() or path.stat().st_size > 4 * 1024 * 1024:
            raise ValueError("Invalid H3 project preset file.")
        raw = path.read_bytes()
        result["preset"] = _validate_preset(json.loads(raw), fields)
        result["revision"] = hashlib.sha256(raw).hexdigest()
    return result


def save_project(output, name, fields, preset, *, create, revision):
    folder = project_dir(output, name)
    preset = _validate_preset(preset, fields)
    raw = json.dumps(preset, indent=2, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(raw) > 4 * 1024 * 1024:
        raise ValueError("Project preset is too large.")
    with _PROJECT_LOCK:
        if create:
            if folder.exists():
                raise FileExistsError("A project with that name already exists. Open it or choose a new name.")
            folder.mkdir(parents=True)
        else:
            existing = read_project(output, name, fields)
            if not existing["exists"] or existing["revision"] != revision:
                raise FileExistsError("This project changed on disk. Reopen it or create a new project.")
        # Publish only a complete preset. Never replace takes, selections or stitches.
        path = inside(folder, PRESET_FILE)
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            staged = Path(tmp) / PRESET_FILE
            staged.write_bytes(raw)
            staged.replace(path)
        return {"name": folder.name, "exists": True, "preset": preset,
                "revision": hashlib.sha256(raw).hexdigest()}


def latest_stitches(project):
    """Find each pass's newest completed cut, excluding temporary render folders."""
    movies = {}
    for stage in (1, 2):
        candidates = (path for path in project.glob(f"Stitch_Pass{stage}_*.mp4")
                      if not path.is_symlink() and path.is_file())
        path = max(candidates, key=lambda file: file.stat().st_mtime_ns, default=None)
        if path:
            movies[str(stage)] = str(path)
    return movies


def draft_path(file):
    path = Path(file).expanduser().resolve()
    if path.suffix.lower() != ".latent" or not path.is_file():
        raise ValueError(f"Missing draft latent: {file}")
    return path


def take_folder(project, draft):
    stat = draft.stat()
    identity = f"{draft}\n{stat.st_size}\n{stat.st_mtime_ns}"
    key = hashlib.sha256(identity.encode()).hexdigest()[:12]
    return inside(project, f"{draft.stem}_{key}")


def _versions(folder, stage, stem):
    """Only complete, published pairs are available for playback or selection."""
    if not folder.is_dir():
        return
    for path in sorted(folder.iterdir(), reverse=True):
        if not re.fullmatch(fr"pass{stage}_[0-9]{{6}}", path.name) or path.is_symlink():
            continue
        latent = inside(folder, path.name, stem + "_Upscale.latent")
        if latent.is_file() and inside(folder, path.name, stem + "_Upscale.mp4").is_file():
            yield latent


def _active(folder, stage, stem):
    marker = inside(folder, ".selected")
    selected = marker.read_text(encoding="ascii") if marker.is_file() else None
    fallback = None
    for latent in _versions(folder, stage, stem):
        if latent.parent.name == selected:
            return latent
        if fallback is None and not (latent.parent / ".requeued").exists():
            fallback = latent
            if not selected:
                break
    return fallback


def approvals(project, draft):
    first = _active(take_folder(project, draft), 1, draft.stem)
    # Each first take retains its own second-pass selection.
    second = _active(first.parent, 2, draft.stem) if first else None
    return {1: first, 2: second}


def _select(directory):
    marker = inside(directory.parent, ".selected")
    with tempfile.TemporaryDirectory(dir=directory.parent) as tmp:
        staged = Path(tmp) / "choice"
        staged.write_text(directory.name, encoding="ascii")
        staged.replace(marker)


def take_history(project, draft, stage, select=None):
    """Enumerate both passes by original draft, never write to a client-supplied path."""
    folder = take_folder(project, draft)
    rows = []
    for first in _versions(folder, 1, draft.stem):
        versions = (first,) if stage == 1 else _versions(first.parent, 2, draft.stem)
        for latent in versions:
            if select is not None and str(latent) == select:
                if stage == 2:
                    _select(latent.parent)
                _select(first.parent)
                return
            rows.append({
                "file": str(latent), "take": int(latent.parent.name.split("_")[1]),
                "first": int(first.parent.name.split("_")[1]),
                "requeued": (latent.parent / ".requeued").exists(),
            })
    if select is not None:
        raise ValueError("This take is unavailable. Refresh the clip list.")
    return rows


def publish(folder, stage, write, *, requeued=False):
    """Publish a complete pair. A review retry must never replace an approval."""
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder, prefix=".pending-") as tmp:
        name = write(Path(tmp))
        versions = [int(p.name.split("_")[1]) for p in folder.iterdir()
                    if re.fullmatch(fr"pass{stage}_[0-9]{{6}}", p.name)]
        version = max(versions, default=0) + 1
        if version > 999999:
            raise ValueError("Project version limit reached. Choose a new project.")
        dest = inside(folder, f"pass{stage}_{version:06d}")
        if requeued:
            (Path(tmp) / ".requeued").touch()
        Path(tmp).rename(dest)
        if not requeued and (folder / ".selected").exists():
            _select(dest)
    return dest / name


def resolve_link(draft, links, role, output, drafts):
    name = links.get(role)
    if not name:
        return None
    if isinstance(name, str) and name.endswith(".latent") and not re.search(r'[/\\:\x00]', name):
        folder = (links.get("folders") or {}).get(role)
        if isinstance(folder, str):
            candidate = (output / folder / name).resolve()
            if candidate.is_relative_to(output) and candidate.is_file():
                return candidate
        candidate = (draft.parent / name).resolve()
        if candidate.is_file():
            return candidate
        matches = [path for path in drafts if path.name == name]
        if len(matches) == 1:
            return matches[0]
    if role == "keystone":
        raise ValueError(f"{draft.name} needs keystone {name}. Add the original keystone latent and upscale it first.")
    return None


def _pending_retake(path, stage, takes, redo):
    # A mark identifies one published take. It expires as soon as the
    # selection changes, including partway through a batch.
    current = takes[path][stage]
    return current is not None and redo.get(path, {}).get(str(stage)) == str(current)


def pass_order(drafts, stage, links, takes, redo):
    """Render ready shots in timeline order, resolving saved links per pass."""
    pending = {}
    for path in drafts:
        if takes[path][stage] and not _pending_retake(path, stage, takes, redo):
            continue
        if stage == 2 and not takes[path][1]:
            raise ValueError(f"{path.name} needs an approved Pass 1. Run Pass 1 or Both first.")
        key = links[path].get("keystone")
        if key and key not in drafts and not takes[key][stage]:
            raise ValueError(f"{path.name} needs Pass {stage} of keystone {key.name}. "
                             "Add the keystone to the batch or upscale it in this project first.")
        pending[path] = links[path]

    # Resolve only explicit draft links. Inferred reverse holds would make
    # every continuation wait on its own successor.
    deps = {p: {other for other in refs.values() if other in pending} for p, refs in pending.items()}
    while True:
        try:
            plan = TopologicalSorter(deps)
            plan.prepare()
            break
        except CycleError as exc:
            # Release an optional hold within the cycle, never a keystone
            # or a shot outside the cycle. Prefer keeping Before over After.
            cycle = exc.args[1]
            edges = [(child, parent) for parent, child in zip(cycle, cycle[1:])
                     if pending[child].get("keystone") != parent]
            if not edges:
                raise ValueError(f"Circular keystone links at {cycle[0].name}.") from exc
            child, parent = min(edges, key=lambda edge: pending[edge[0]].get("before") == edge[1])
            deps[child].remove(parent)

    order = []
    positions = {path: i for i, path in enumerate(drafts)}
    ready = set()
    while plan.is_active():
        ready.update(plan.get_ready())
        path = min(ready, key=positions.get)
        ready.remove(path)
        order.append(path)
        plan.done(path)
    return order


def context_for(path, stage, drafts, records, links, takes, redo, *, warn=None):
    """Respect the draft's opening. A continuation can also match its successor."""
    record = dict(records[path])
    paths = dict(links[path])
    # An insert points to its destination, never the other way around.
    # Only extend the ending when the next shot continues it.
    following = drafts.index(path) + 1
    if not record.get("after") and following < len(drafts):
        adjacent = drafts[following]
        if links[adjacent].get("before") == path and takes[adjacent][stage]:
            count = records[adjacent].get("head")
            if count:
                paths["after"] = adjacent
                record["after"] = adjacent.name
                record["tail"] = count
                redraw = records[adjacent].get("head_redraw")
                if redraw:
                    record["tail_redraw"] = redraw
    # A saved role alone makes apply_context lock the draft samples, even
    # without a source. Release the entire edge when its take is unavailable.
    for role, edge in (("before", "head"), ("after", "tail")):
        if not record.get(role):
            continue
        other = paths.get(role)
        if other and takes[other][stage]:
            if not _pending_retake(other, stage, takes, redo):
                continue
        elif warn:
            missing = f"has no approved Pass {stage} take" if other else "was not found"
            warn(f"{path.name} · Pass {stage} · {role.title()} clip {record[role]} {missing}. "
                 f"Skipping the {role.title()} hold. Upscale that clip first to use it.")
        paths.pop(role, None)
        record.pop(role)
        record[edge] = 0
        record.pop(edge + "_redraw", None)
        if isinstance(record.get("folders"), dict):
            record["folders"] = {k: v for k, v in record["folders"].items() if k != role}
    sources = {role: takes[other][stage] for role, other in paths.items() if other and takes[other][stage]}
    if record.get("keystone") and "keystone" not in sources:
        raise ValueError(f"Upscale keystone {record['keystone']} to Pass {stage} first.")
    return record, sources
