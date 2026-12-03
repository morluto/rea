"""Design system operations: components, instances, variants, slots, tokens, themes, external library sync, and token/doc export (roadmap M9)."""
from __future__ import annotations

import copy
import hashlib
import json
import os
import re
from dataclasses import asdict, dataclass, field
from html import escape
from pathlib import Path
from urllib.parse import unquote

from . import fonts
from .editor_ops import EditorError, _collect_ids, _find_with_parent, _fresh_id, _reassign_ids
from .imports import ImportRegistry
from .paths import network_file_url, network_path
from .render.tree import expand
from .session import DocumentSession, _atomic_write


def _sync_dir() -> Path:
    env = os.environ.get("PENX_SYNC_DIR")
    return Path(env) if env else (Path.home() / ".penx" / "sync")


def _sync_manifest_path(doc_path: Path) -> Path:
    key = hashlib.sha256(str(doc_path.resolve()).encode("utf-8")).hexdigest()[:24]
    return _sync_dir() / f"{key}.json"


def _load_sync_manifest(doc_path: Path) -> dict:
    p = _sync_manifest_path(doc_path)
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_sync_manifest(doc_path: Path, manifest: dict) -> None:
    p = _sync_manifest_path(doc_path)
    _atomic_write(p, (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))


def _hash_obj(obj) -> str:
    raw = json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def _css_var_name(name: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", name.replace(":", "-")).strip("-").lower()
    return f"--{slug or 'token'}"


# ---- Components, Instances, Variants & Slots ------------------------------------------------------------

def make_component(session: DocumentSession, node_id: str) -> dict:
    """Promote an existing node to a reusable component (`reusable: true`)."""
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, node_id)
    if hit is None:
        raise EditorError(f"Node not found: {node_id!r}")
    hit[0]["reusable"] = True
    session.commit(doc, label=f"make component {node_id}")
    return hit[0]


def instantiate_component(
    session: DocumentSession,
    parent_id: str | None,
    ref_target: str,
    *,
    x: float = 0.0,
    y: float = 0.0,
    name: str | None = None,
    descendants: dict | None = None,
    theme: dict[str, str] | None = None,
    variant: dict[str, str] | None = None,
) -> dict:
    """Insert a `ref` component instance targeting a local ID or external `alias:id`."""
    doc = copy.deepcopy(session.doc)
    taken = _collect_ids(doc, set())
    if parent_id is None:
        pages = [c for c in (doc.get("children") or []) if isinstance(c, dict) and c.get("type") == "page"]
        if not pages:
            raise EditorError("Document has no page")
        parent = pages[0]
    else:
        hit = _find_with_parent(doc, parent_id)
        if hit is None:
            raise EditorError(f"Parent not found: {parent_id!r}")
        parent = hit[0]

    inst: dict = {
        "type": "ref",
        "id": _fresh_id(taken),
        "ref": ref_target,
        "x": x,
        "y": y,
    }
    if name:
        inst["name"] = name
    if descendants:
        inst["descendants"] = copy.deepcopy(descendants)
    if theme:
        inst["theme"] = dict(theme)
    if variant:
        inst["variant"] = {str(k): str(v) for k, v in variant.items()}
    parent.setdefault("children", []).append(inst)
    session.commit(doc, label=f"instantiate {ref_target}")
    return inst


def detach_instance(session: DocumentSession, instance_id: str) -> dict:
    """Detach a `ref` instance into concrete standalone nodes preserving overrides and fresh IDs."""
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, instance_id)
    if hit is None:
        raise EditorError(f"Instance not found: {instance_id!r}")
    node, parent, idx = hit
    if node.get("type") != "ref":
        raise EditorError(f"Node {instance_id!r} is not a component instance (ref)")

    exp = expand(doc, base=session.path.parent)
    # Locate expanded RNode matching instance_id
    def find_rnode(rnode):
        if rnode.id == instance_id:
            return rnode
        for c in rnode.children:
            h = find_rnode(c)
            if h is not None:
                return h
        return None

    target_r = None
    for pg in exp.pages:
        target_r = find_rnode(pg)
        if target_r is not None:
            break
    if target_r is None:
        raise EditorError(f"Could not expand instance {instance_id!r}")

    def materialize(rn) -> dict:
        out = copy.deepcopy(rn.data)
        out.pop("reusable", None)
        out.pop("ref", None)
        out.pop("descendants", None)
        if rn.children:
            out["children"] = [materialize(c) for c in rn.children]
        return out

    detached = materialize(target_r)
    taken = _collect_ids(doc, set())
    taken.discard(instance_id)
    detached = _reassign_ids(detached, taken)
    detached["id"] = instance_id  # keep root ID stable for callers
    parent["children"][idx] = detached
    session.commit(doc, label=f"detach {instance_id}")
    return detached


def reset_instance_overrides(session: DocumentSession, instance_id: str) -> dict:
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, instance_id)
    if hit is None or hit[0].get("type") != "ref":
        raise EditorError(f"Instance not found: {instance_id!r}")
    hit[0].pop("descendants", None)
    session.commit(doc, label=f"reset overrides {instance_id}")
    return hit[0]


def push_overrides_to_master(session: DocumentSession, instance_id: str) -> int:
    """Push a local instance's `descendants` overrides up into its master component and clear them on the instance."""
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, instance_id)
    if hit is None or hit[0].get("type") != "ref":
        raise EditorError(f"Instance not found: {instance_id!r}")
    inst = hit[0]
    ref_id = str(inst.get("ref") or "")
    if ":" in ref_id:
        raise EditorError("Cannot push overrides directly to an external imported library component")
    master_hit = _find_with_parent(doc, ref_id)
    if master_hit is None:
        raise EditorError(f"Master component not found: {ref_id!r}")
    master = master_hit[0]
    desc = inst.get("descendants") or {}
    applied = 0
    for target_path, patch_props in desc.items():
        if not isinstance(patch_props, dict):
            continue
        leaf_id = target_path.split("/")[-1]
        sub_hit = _find_with_parent({"children": [master]}, leaf_id)
        if sub_hit is not None:
            for k, v in patch_props.items():
                if k != "id":
                    sub_hit[0][k] = copy.deepcopy(v)
            applied += 1
    inst.pop("descendants", None)
    session.commit(doc, label=f"push overrides from {instance_id}")
    return applied


def create_variants_set(
    session: DocumentSession,
    parent_id: str | None,
    name: str,
    axes: dict[str, list[str]],
    variants: list[tuple[dict[str, str], dict]],
    *,
    x: float = 0.0,
    y: float = 0.0,
) -> dict:
    """Create a Pen 2.26 `variants` component set (`reusable: axes`) with variant children."""
    doc = copy.deepcopy(session.doc)
    taken = _collect_ids(doc, set())
    if parent_id is None:
        pages = [c for c in (doc.get("children") or []) if isinstance(c, dict) and c.get("type") == "page"]
        if not pages:
            raise EditorError("Document has no page")
        parent = pages[0]
    else:
        hit = _find_with_parent(doc, parent_id)
        if hit is None:
            raise EditorError(f"Parent not found: {parent_id!r}")
        parent = hit[0]

    children = []
    for axis_vals, spec in variants:
        child = copy.deepcopy(spec)
        child.setdefault("type", "frame")
        if not child.get("id") or child["id"] in taken:
            child["id"] = _fresh_id(taken)
        else:
            taken.add(child["id"])
        child["reusable"] = dict(axis_vals)
        children.append(child)

    vset = {
        "type": "variants",
        "id": _fresh_id(taken),
        "name": name,
        "x": x,
        "y": y,
        "reusable": {k: list(v) for k, v in axes.items()},
        "layout": "horizontal",
        "gap": 16,
        "padding": 16,
        "children": children,
    }
    parent.setdefault("children", []).append(vset)
    session.commit(doc, label=f"create variants {name}")
    return vset


def set_instance_variant(session: DocumentSession, instance_id: str, variant_props: dict[str, str]) -> dict:
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, instance_id)
    if hit is None or hit[0].get("type") != "ref":
        raise EditorError(f"Instance not found: {instance_id!r}")
    cur = hit[0].get("variant")
    merged = dict(cur) if isinstance(cur, dict) else {}
    for k, v in variant_props.items():
        merged[str(k)] = str(v)
    hit[0]["variant"] = merged
    session.commit(doc, label=f"set variant {instance_id}")
    return hit[0]


def define_slot(session: DocumentSession, frame_id: str, allowed_ids: list[str] | None = None) -> dict:
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, frame_id)
    if hit is None or hit[0].get("type") != "frame":
        raise EditorError(f"Slot container frame not found: {frame_id!r}")
    hit[0]["slot"] = list(allowed_ids) if allowed_ids is not None else []
    session.commit(doc, label=f"define slot {frame_id}")
    return hit[0]


def fill_slot(session: DocumentSession, instance_id: str, slot_id: str, children: list[dict]) -> dict:
    doc = copy.deepcopy(session.doc)
    taken = _collect_ids(doc, set())
    hit = _find_with_parent(doc, instance_id)
    if hit is None or hit[0].get("type") != "ref":
        raise EditorError(f"Instance not found: {instance_id!r}")
    cloned = []
    for c in children:
        item = copy.deepcopy(c)
        if not item.get("id") or item["id"] in taken:
            item["id"] = _fresh_id(taken)
        else:
            taken.add(item["id"])
        cloned.append(item)
    desc = hit[0].setdefault("descendants", {})
    desc.setdefault(slot_id, {})["children"] = cloned
    session.commit(doc, label=f"fill slot {instance_id}/{slot_id}")
    return hit[0]


# ---- Variables & Themes CRUD ----------------------------------------------------------------------------

def set_variable(session: DocumentSession, name: str, var_type: str, value) -> dict:
    if var_type not in ("color", "number", "string", "boolean"):
        raise EditorError(f"Invalid variable type: {var_type!r}")
    doc = copy.deepcopy(session.doc)
    variables = doc.setdefault("variables", {})
    variables[name] = {"type": var_type, "value": copy.deepcopy(value)}
    session.commit(doc, label=f"set variable {name}")
    return variables[name]


def delete_variable(session: DocumentSession, name: str) -> bool:
    doc = copy.deepcopy(session.doc)
    variables = doc.get("variables")
    if not isinstance(variables, dict) or name not in variables:
        return False
    del variables[name]
    session.commit(doc, label=f"delete variable {name}")
    return True


def set_theme_axis(session: DocumentSession, axis: str, values: list[str]) -> list[str]:
    if not axis or not values:
        raise EditorError("Theme axis and non-empty values list are required")
    doc = copy.deepcopy(session.doc)
    themes = doc.setdefault("themes", {})
    themes[axis] = [str(v) for v in values]
    session.commit(doc, label=f"set theme axis {axis}")
    return themes[axis]


def delete_theme_axis(session: DocumentSession, axis: str) -> bool:
    doc = copy.deepcopy(session.doc)
    themes = doc.get("themes")
    if not isinstance(themes, dict) or axis not in themes:
        return False
    del themes[axis]
    session.commit(doc, label=f"delete theme axis {axis}")
    return True


def set_node_theme(session: DocumentSession, node_id: str, theme: dict[str, str] | None) -> dict:
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, node_id)
    if hit is None:
        raise EditorError(f"Node not found: {node_id!r}")
    if theme:
        hit[0]["theme"] = dict(theme)
    else:
        hit[0].pop("theme", None)
    session.commit(doc, label=f"set theme on {node_id}")
    return hit[0]


# ---- External Library Imports & Synchronization ---------------------------------------------------------

def add_import(session: DocumentSession, alias: str, relative_path: str) -> None:
    if not alias or ":" in alias:
        raise EditorError(f"Invalid import alias: {alias!r}")
    decoded = unquote(relative_path)
    if network_path(relative_path) or network_path(decoded) or network_file_url(relative_path):
        raise EditorError(f"Network/UNC import paths are forbidden: {relative_path!r}")
    doc = copy.deepcopy(session.doc)
    doc.setdefault("imports", {})[alias] = relative_path
    session.commit(doc, label=f"add import {alias}")


@dataclass
class SyncReport:
    alias_reports: dict[str, dict] = field(default_factory=dict)
    updated_components: list[str] = field(default_factory=list)
    added_components: list[str] = field(default_factory=list)
    removed_components: list[str] = field(default_factory=list)
    updated_tokens: list[str] = field(default_factory=list)
    added_tokens: list[str] = field(default_factory=list)
    removed_tokens: list[str] = field(default_factory=list)
    synced_theme_axes: list[str] = field(default_factory=list)
    preserved_overrides: int = 0
    pruned_stale_overrides: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    applied: bool = False

    def as_dict(self) -> dict:
        return asdict(self)


def _descendant_ids_of(node: dict) -> set[str]:
    out: set[str] = set()

    def walk(n: dict, prefix: str = "") -> None:
        for c in n.get("children") or []:
            if not isinstance(c, dict):
                continue
            cid = c.get("id")
            if isinstance(cid, str) and cid:
                out.add(cid)
                full = f"{prefix}/{cid}" if prefix else cid
                out.add(full)
                walk(c, full)
            else:
                walk(c, prefix)

    walk(node)
    return out


def sync_imports(session: DocumentSession, *, apply: bool = True) -> SyncReport:
    """Detect and reconcile upstream changes in imported `.pen` libraries while preserving instance overrides & themes."""
    doc = copy.deepcopy(session.doc)
    reg = ImportRegistry(doc, base=session.path.parent, doc_path=session.path)
    report = SyncReport()
    for err in reg.errors:
        report.errors.append(f"{err.code} ({err.alias}): {err.message}")

    # Sync manifest lives outside `.pen` (`~/.penx/sync/` or `PENX_SYNC_DIR`) so `.pen` files gain zero proprietary keys
    manifest = _load_sync_manifest(session.path)
    new_manifest: dict = {}
    doc_changed = False
    manifest_changed = False

    for alias, imp in reg.imports.items():
        prev = manifest.get(alias) if isinstance(manifest.get(alias), dict) else {}
        prev_comps = prev.get("components") if isinstance(prev.get("components"), dict) else {}
        prev_tokens = prev.get("tokens") if isinstance(prev.get("tokens"), dict) else {}

        imp_reusable = {
            cid: cnode for cid, (cnode, _) in imp.index.items()
            if cnode.get("reusable") is True or isinstance(cnode.get("reusable"), dict)
        }
        imp_vars = imp.doc.get("variables") if isinstance(imp.doc.get("variables"), dict) else {}
        imp_themes = imp.doc.get("themes") if isinstance(imp.doc.get("themes"), dict) else {}

        cur_comps = {cid: _hash_obj(cnode) for cid, cnode in imp_reusable.items()}
        cur_tokens = {vname: _hash_obj(vspec) for vname, vspec in imp_vars.items() if isinstance(vspec, dict)}

        added_c = [f"{alias}:{cid}" for cid in sorted(cur_comps) if cid not in prev_comps]
        updated_c = [f"{alias}:{cid}" for cid in sorted(cur_comps) if cid in prev_comps and prev_comps[cid] != cur_comps[cid]]
        removed_c = [f"{alias}:{cid}" for cid in sorted(prev_comps) if cid not in cur_comps]

        added_t = [f"{alias}:{vn}" for vn in sorted(cur_tokens) if vn not in prev_tokens]
        updated_t = [f"{alias}:{vn}" for vn in sorted(cur_tokens) if vn in prev_tokens and prev_tokens[vn] != cur_tokens[vn]]
        removed_t = [f"{alias}:{vn}" for vn in sorted(prev_tokens) if vn not in cur_tokens]

        report.added_components.extend(added_c)
        report.updated_components.extend(updated_c)
        report.removed_components.extend(removed_c)
        report.added_tokens.extend(added_t)
        report.updated_tokens.extend(updated_t)
        report.removed_tokens.extend(removed_t)

        # Merge upstream theme axes & values without clobbering local theme values or overrides
        if imp_themes:
            doc_themes = doc.setdefault("themes", {})
            for axis, vals in imp_themes.items():
                if not isinstance(vals, list):
                    continue
                if axis not in doc_themes:
                    doc_themes[axis] = list(vals)
                    report.synced_theme_axes.append(axis)
                    doc_changed = True
                elif isinstance(doc_themes[axis], list):
                    merged = list(doc_themes[axis])
                    for v in vals:
                        if v not in merged:
                            merged.append(v)
                            doc_changed = True
                    if merged != doc_themes[axis]:
                        doc_themes[axis] = merged
                        report.synced_theme_axes.append(axis)

        new_manifest[alias] = {"path": str(imp.path.name), "components": cur_comps, "tokens": cur_tokens}
        report.alias_reports[alias] = {
            "path": str(imp.path),
            "components": len(cur_comps),
            "tokens": len(cur_tokens),
            "updatedComponents": updated_c,
            "updatedTokens": updated_t,
            "removedComponents": removed_c,
        }
        if prev != new_manifest[alias]:
            manifest_changed = True

    # Walk consumer refs to reconcile overrides: preserve all valid instance overrides, prune only truly removed descendants
    def walk_refs(node: dict) -> None:
        nonlocal doc_changed
        if node.get("type") == "ref":
            ref_str = str(node.get("ref") or "")
            if ":" in ref_str:
                target = reg.resolve_node(ref_str)
                if target is None:
                    if ref_str not in report.removed_components:
                        report.removed_components.append(ref_str)
                else:
                    master, _ptr, _imp = target
                    valid_ids = _descendant_ids_of(master)
                    desc = node.get("descendants")
                    if isinstance(desc, dict):
                        stale = [k for k in desc if k not in valid_ids and k.split("/")[-1] not in valid_ids]
                        for k in stale:
                            report.pruned_stale_overrides.append(f"{node.get('id')}:{k}")
                            if apply:
                                del desc[k]
                                doc_changed = True
                        report.preserved_overrides += len(desc)
        for c in node.get("children") or []:
            if isinstance(c, dict):
                walk_refs(c)

    for pg in doc.get("children") or []:
        if isinstance(pg, dict):
            walk_refs(pg)

    if apply and (doc_changed or manifest_changed):
        if doc_changed:
            session.commit(doc, label="sync imports")
        _save_sync_manifest(session.path, new_manifest)
        report.applied = True
    return report


# ---- Design System Export (W3C Tokens JSON, CSS Custom Properties, Markdown & HTML Docs) ----------------

def _collect_all_tokens(doc: dict, base: Path | None = None) -> tuple[dict[str, dict], dict[str, list[str]]]:
    """Combine local document tokens + imported library tokens (namespaced `alias:name`) and themes."""
    tokens: dict[str, dict] = {}
    themes: dict[str, list[str]] = {}
    if isinstance(doc.get("themes"), dict):
        for k, v in doc["themes"].items():
            if isinstance(v, list):
                themes[k] = [str(x) for x in v]
    if isinstance(doc.get("variables"), dict):
        for k, v in doc["variables"].items():
            if isinstance(v, dict):
                tokens[k] = copy.deepcopy(v)
    reg = ImportRegistry(doc, base=base)
    for alias, imp in reg.imports.items():
        imp_themes = imp.doc.get("themes") if isinstance(imp.doc.get("themes"), dict) else {}
        imp_vars = imp.doc.get("variables") if isinstance(imp.doc.get("variables"), dict) else {}
        for k, v in imp_themes.items():
            if isinstance(v, list):
                themes.setdefault(k, [str(x) for x in v])
        for k, v in imp_vars.items():
            if isinstance(v, dict):
                tokens[f"{alias}:{k}"] = copy.deepcopy(v)
    return tokens, themes


def _default_token_value(spec: dict, themes: dict[str, list[str]]):
    val = spec.get("value")
    if not isinstance(val, list):
        return val
    # Pick entry matching default theme (first value per axis) or first entry
    defaults = {k: v[0] for k, v in themes.items() if v}
    for item in val:
        if isinstance(item, dict):
            th = item.get("theme") or {}
            if not th or all(defaults.get(k) == v for k, v in th.items()):
                return item.get("value")
    for item in val:
        if isinstance(item, dict) and "value" in item:
            return item["value"]
    return None


def export_tokens_json(doc: dict, *, base: Path | None = None) -> dict:
    """Export design tokens in W3C Design Tokens Community Group format (`.tokens.json`)."""
    tokens, themes = _collect_all_tokens(doc, base=base)
    type_map = {"color": "color", "number": "number", "string": "string", "boolean": "boolean"}
    out: dict = {"$schema": "https://tr.designtokens.org/format/", "$themes": themes}
    for name, spec in sorted(tokens.items()):
        t = type_map.get(spec.get("type", ""), "string")
        default_val = _default_token_value(spec, themes)
        entry: dict = {"$type": t, "$value": default_val}
        if isinstance(spec.get("value"), list):
            entry["$extensions"] = {
                "penx.themes": [
                    {"theme": item.get("theme") or {}, "value": item.get("value")}
                    for item in spec["value"] if isinstance(item, dict)
                ]
            }
        # Support nested dot/colon grouping (e.g. `ui:brand` -> `out["ui"]["brand"]`)
        parts = re.split(r"[:.]", name)
        cur = out
        for p in parts[:-1]:
            cur = cur.setdefault(p, {})
        cur[parts[-1]] = entry
    return out


def export_tokens_css(doc: dict, *, base: Path | None = None) -> str:
    """Export CSS custom properties with `:root` defaults and `[data-theme-<axis>="<val>"]` overrides."""
    tokens, themes = _collect_all_tokens(doc, base=base)
    root_lines: list[str] = []
    themed_blocks: dict[tuple[tuple[str, str], ...], list[str]] = {}
    defaults = {k: v[0] for k, v in themes.items() if v}

    for name, spec in sorted(tokens.items()):
        var = _css_var_name(name)
        t = spec.get("type")
        def fmt(v) -> str:
            if t == "boolean":
                return "1" if v else "0"
            return re.sub(r"[\r\n;{}]+", " ", str(v)).strip()

        dval = _default_token_value(spec, themes)
        if dval is not None:
            root_lines.append(f"  {var}: {fmt(dval)};")

        raw_val = spec.get("value")
        if isinstance(raw_val, list):
            for item in raw_val:
                if not isinstance(item, dict) or not isinstance(item.get("theme"), dict):
                    continue
                th = item["theme"]
                if not th or all(defaults.get(k) == v for k, v in th.items()):
                    continue
                key = tuple(sorted((str(k), str(v)) for k, v in th.items()))
                themed_blocks.setdefault(key, []).append(f"  {var}: {fmt(item.get('value'))};")

    def _sel_attr(k: str) -> str:
        slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", k).strip("-").lower()
        return slug or "axis"

    def _sel_val(v: str) -> str:
        return v.replace("\\", "\\\\").replace('"', '\\"').replace("\r", "").replace("\n", "")

    blocks = ["/* Generated by PenX Design System Exporter */", ":root {\n" + "\n".join(root_lines) + "\n}"]
    for key, lines in sorted(themed_blocks.items()):
        selector = "".join(f'[data-theme-{_sel_attr(k)}="{_sel_val(v)}"]' for k, v in key)
        blocks.append(f"{selector} {{\n" + "\n".join(lines) + "\n}")
    return fonts.style_text("\n\n".join(blocks) + "\n")


def _collect_components(doc: dict) -> list[dict]:
    out: list[dict] = []

    def walk(node: dict) -> None:
        reusable = node.get("reusable")
        if reusable is True or isinstance(reusable, dict):
            slots = []

            def find_slots(n: dict) -> None:
                if "slot" in n:
                    slots.append(str(n.get("name") or n.get("id") or "slot"))
                for ch in n.get("children") or []:
                    if isinstance(ch, dict):
                        find_slots(ch)

            find_slots(node)
            out.append({
                "id": str(node.get("id") or ""),
                "name": str(node.get("name") or node.get("id") or ""),
                "type": str(node.get("type") or ""),
                "axes": reusable if isinstance(reusable, dict) else None,
                "variantCount": len(node.get("children") or []) if node.get("type") == "variants" else 0,
                "slots": slots,
            })
            if node.get("type") == "variants":
                return  # don't list internal variant rows as separate top-level components
        for c in node.get("children") or []:
            if isinstance(c, dict):
                walk(c)

    for pg in doc.get("children") or []:
        if isinstance(pg, dict):
            walk(pg)
    return out


def export_system_markdown(doc: dict, *, title: str = "Design System", base: Path | None = None) -> str:
    tokens, themes = _collect_all_tokens(doc, base=base)
    comps = _collect_components(doc)
    imports = doc.get("imports") if isinstance(doc.get("imports"), dict) else {}

    lines = [f"# {title}", "", f"- Schema version: `{doc.get('version', '2.26')}`",
             f"- Tokens: **{len(tokens)}** · Theme axes: **{len(themes)}** · Components: **{len(comps)}**", ""]

    if themes:
        lines += ["## Themes", "", "| Axis | Values | Default |", "| --- | --- | --- |"]
        for axis, vals in sorted(themes.items()):
            lines.append(f"| `{axis}` | {', '.join(f'`{v}`' for v in vals)} | `{vals[0] if vals else ''}` |")
        lines.append("")

    if tokens:
        lines += ["## Design Tokens", "", "| Token | CSS Variable | Type | Default | Themes |", "| --- | --- | --- | --- | --- |"]
        for name, spec in sorted(tokens.items()):
            dval = _default_token_value(spec, themes)
            th_summary = "-"
            if isinstance(spec.get("value"), list):
                bits = [f"{item.get('theme')}: `{item.get('value')}`" for item in spec["value"] if isinstance(item, dict)]
                th_summary = "; ".join(bits)
            lines.append(f"| `${name}` | `{_css_var_name(name)}` | `{spec.get('type')}` | `{dval}` | {th_summary} |")
        lines.append("")

    if comps:
        lines += ["## Components & Variants", "", "| Name | ID | Type | Variant Axes | Slots |", "| --- | --- | --- | --- | --- |"]
        for c in comps:
            axes_str = ", ".join(f"{k}=[{', '.join(v)}]" for k, v in c["axes"].items()) if c["axes"] else "-"
            slots_str = ", ".join(f"`{s}`" for s in c["slots"]) if c["slots"] else "-"
            lines.append(f"| {c['name']} | `{c['id']}` | `{c['type']}` | {axes_str} | {slots_str} |")
        lines.append("")

    if imports:
        lines += ["## Imported Libraries", "", "| Alias | Path |", "| --- | --- |"]
        for alias, p in sorted(imports.items()):
            lines.append(f"| `{alias}` | `{p}` |")
        lines.append("")

    return "\n".join(lines)


def export_system_html(doc: dict, *, title: str = "Design System", base: Path | None = None) -> str:
    tokens, themes = _collect_all_tokens(doc, base=base)
    comps = _collect_components(doc)
    css_vars = export_tokens_css(doc, base=base)

    token_rows = []
    for name, spec in sorted(tokens.items()):
        dval = _default_token_value(spec, themes)
        swatch = (f'<span class="sw" style="background:{escape(str(dval), quote=True)}"></span>'
                  if spec.get("type") == "color" and dval else "")
        token_rows.append(
            f"<tr><td><code>${escape(name)}</code></td><td><code>{escape(_css_var_name(name))}</code></td>"
            f"<td>{escape(str(spec.get('type')))}</td><td>{swatch}<code>{escape(str(dval))}</code></td></tr>"
        )
    comp_rows = []
    for c in comps:
        axes = ", ".join(f"{k}: {', '.join(v)}" for k, v in c["axes"].items()) if c["axes"] else "-"
        slots = ", ".join(c["slots"]) if c["slots"] else "-"
        comp_rows.append(
            f"<tr><td><strong>{escape(c['name'])}</strong></td><td><code>{escape(c['id'])}</code></td>"
            f"<td>{escape(c['type'])}</td><td>{escape(axes)}</td><td>{escape(slots)}</td></tr>"
        )
    return (
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n"
        f"<title>{escape(title)}</title>\n<style>\n{fonts.style_text(css_vars)}\n"
        "body{font:14px/1.5 system-ui,sans-serif;max-width:960px;margin:32px auto;padding:0 20px;color:#0f172a}\n"
        "table{width:100%;border-collapse:collapse;margin:16px 0}th,td{border:1px solid #e2e8f0;padding:8px 10px;text-align:left}\n"
        "th{background:#f8fafc}.sw{display:inline-block;width:14px;height:14px;border-radius:3px;border:1px solid #cbd5e1;vertical-align:middle;margin-right:6px}\n"
        "</style>\n</head>\n<body>\n"
        f"<h1>{escape(title)}</h1>\n"
        f"<p>Tokens: {len(tokens)} · Theme axes: {len(themes)} · Components: {len(comps)}</p>\n"
        "<h2>Design Tokens</h2>\n<table><thead><tr><th>Token</th><th>CSS Variable</th><th>Type</th><th>Default</th></tr></thead>"
        f"<tbody>{''.join(token_rows)}</tbody></table>\n"
        "<h2>Components &amp; Variants</h2>\n<table><thead><tr><th>Name</th><th>ID</th><th>Type</th><th>Variant Axes</th><th>Slots</th></tr></thead>"
        f"<tbody>{''.join(comp_rows)}</tbody></table>\n"
        "</body>\n</html>\n"
    )


def export_design_system(doc: dict, out_dir: Path, *, title: str = "Design System",
                         base: Path | None = None, fmt: str = "all") -> list[str]:
    """Write W3C `tokens.json`, `tokens.css`, `design-system.md`, and `design-system.html` into `out_dir`."""
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[str] = []
    if fmt in ("all", "json"):
        p = out_dir / "tokens.json"
        p.write_text(json.dumps(export_tokens_json(doc, base=base), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        written.append(str(p.resolve()))
    if fmt in ("all", "css"):
        p = out_dir / "tokens.css"
        p.write_text(export_tokens_css(doc, base=base), encoding="utf-8")
        written.append(str(p.resolve()))
    if fmt in ("all", "md"):
        p = out_dir / "design-system.md"
        p.write_text(export_system_markdown(doc, title=title, base=base), encoding="utf-8")
        written.append(str(p.resolve()))
    if fmt in ("all", "html"):
        p = out_dir / "design-system.html"
        p.write_text(export_system_html(doc, title=title, base=base), encoding="utf-8")
        written.append(str(p.resolve()))
    return written


__all__ = [
    "SyncReport",
    "add_import",
    "create_variants_set",
    "define_slot",
    "delete_theme_axis",
    "delete_variable",
    "detach_instance",
    "export_design_system",
    "export_system_html",
    "export_system_markdown",
    "export_tokens_css",
    "export_tokens_json",
    "fill_slot",
    "instantiate_component",
    "make_component",
    "push_overrides_to_master",
    "reset_instance_overrides",
    "set_instance_variant",
    "set_node_theme",
    "set_theme_axis",
    "set_variable",
    "sync_imports",
]
