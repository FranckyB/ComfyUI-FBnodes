"""On-disk H3 takes and pass planning. The clip list always stays in edit order."""

import hashlib
from pathlib import Path
import re
import tempfile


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


def pass_order(drafts, stage, links, takes, redo):
    """Schedule keystones before their dependents, even for a reordered timeline."""
    order, visiting = [], set()

    def visit(path):
        current = takes[path][stage]
        if current and redo.get(path, {}).get(str(stage)) != str(current):
            return
        if path in order:
            return
        if path in visiting:
            raise ValueError(f"Circular keystone links at {path.name}.")
        if stage == 2 and not takes[path][1]:
            raise ValueError(f"{path.name} needs an approved Pass 1. Run Pass 1 or Both first.")
        visiting.add(path)
        key = links[path].get("keystone")
        if key in links:
            visit(key)
        elif key and not takes[key][stage]:
            raise ValueError(f"{path.name} needs Pass {stage} of keystone {key.name}. "
                             "Add the keystone to the batch or upscale it in this project first.")
        visiting.remove(path)
        order.append(path)

    for draft in drafts:
        visit(draft)
    return order


def context_for(path, stage, drafts, records, links, takes):
    """Follow explicit links, plus the inverse hold recorded by an adjacent shot."""
    record = dict(records[path])
    paths = dict(links[path])
    index = drafts.index(path)
    for delta, role, edge, reverse, opposite in (
        (-1, "before", "head", "after", "tail"), (1, "after", "tail", "before", "head")
    ):
        if record.get(role) or not 0 <= index + delta < len(drafts):
            continue
        adjacent = drafts[index + delta]
        if links[adjacent].get(reverse) == path and takes[adjacent][stage]:
            count = records[adjacent].get(opposite)
            if count:
                paths[role] = adjacent
                record[role] = adjacent.name
                record[edge] = count
    sources = {role: takes[other][stage] for role, other in paths.items() if other and takes[other][stage]}
    if record.get("keystone") and "keystone" not in sources:
        raise ValueError(f"Upscale keystone {record['keystone']} to Pass {stage} first.")
    return record, sources
