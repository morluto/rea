#!/usr/bin/env python3
"""Generate inert torch.distributed.checkpoint `.metadata` oracle bytes.

Uses PyTorch's own `dcp.save` and `FileSystemReader.read_metadata()` so tests
check REA's static pickle reader against PyTorch's view without requiring
PyTorch at test time. No `.distcp` shard files are stored in oracle.json.
"""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import pickle
import sys
import tempfile

import torch
import torch.distributed.checkpoint as dcp
from torch.distributed.checkpoint.default_planner import DefaultSavePlanner
from torch.distributed.checkpoint.filesystem import FileSystemReader, FileSystemWriter
from torch.distributed.checkpoint.metadata import (
    BytesStorageMetadata,
    ChunkStorageMetadata,
    MetadataIndex,
    TensorProperties,
    TensorStorageMetadata,
)
from torch.distributed.checkpoint.planner import (
    TensorWriteData,
    WriteItem,
    WriteItemType,
)

HERE = Path(__file__).resolve().parent
ORACLE = HERE / "oracle.json"


class TwoChunkSavePlanner(DefaultSavePlanner):
    """Split `sharded.weight` into two row chunks to exercise multi-chunk storage."""

    def create_local_plan(self):
        plan = super().create_local_plan()
        extra = []
        kept = []
        for item in plan.items:
            if item.index.fqn == "sharded.weight":
                tensor = self.state_dict["sharded.weight"]
                props = TensorProperties.create_from_tensor(tensor)
                for idx, start_row in enumerate((0, 2)):
                    chunk = ChunkStorageMetadata(
                        offsets=torch.Size([start_row, 0]),
                        sizes=torch.Size([2, 3]),
                    )
                    extra.append(
                        WriteItem(
                            index=MetadataIndex(
                                fqn=item.index.fqn,
                                offset=chunk.offsets,
                                index=idx,
                            ),
                            type=WriteItemType.SHARD,
                            tensor_data=TensorWriteData(
                                chunk=chunk,
                                properties=props,
                                size=tensor.size(),
                            ),
                        )
                    )
            else:
                kept.append(item)
        plan.items[:] = kept + extra
        return plan

    def resolve_data(self, write_item: WriteItem):
        if (
            write_item.index.fqn == "sharded.weight"
            and write_item.tensor_data is not None
        ):
            tensor = self.state_dict["sharded.weight"]
            chunk = write_item.tensor_data.chunk
            return tensor[
                chunk.offsets[0] : chunk.offsets[0] + chunk.sizes[0],
                chunk.offsets[1] : chunk.offsets[1] + chunk.sizes[1],
            ]
        return super().resolve_data(write_item)


def serialize_metadata(meta):
    tensors = []
    bytes_entries = []
    chunks = []
    for fqn, entry in meta.state_dict_metadata.items():
        if isinstance(entry, TensorStorageMetadata):
            tensors.append(
                {
                    "name": fqn,
                    "dtype": str(entry.properties.dtype).removeprefix("torch."),
                    "shape": [str(dim) for dim in entry.size],
                }
            )
            for chunk in entry.chunks:
                chunks.append(
                    {
                        "fqn": fqn,
                        "offsets": [str(dim) for dim in chunk.offsets],
                        "sizes": [str(dim) for dim in chunk.sizes],
                    }
                )
        elif isinstance(entry, BytesStorageMetadata):
            bytes_entries.append(fqn)
    storages = []
    for idx, info in meta.storage_data.items():
        storages.append(
            {
                "fqn": idx.fqn,
                "chunk_offset": (
                    None if idx.offset is None else [str(d) for d in idx.offset]
                ),
                "chunk_index": idx.index,
                "relative_path": info.relative_path,
                "offset": info.offset,
                "length": info.length,
                "transform_descriptors": (
                    None
                    if info.transform_descriptors is None
                    else list(info.transform_descriptors)
                ),
            }
        )
    storage_meta = None
    if meta.storage_meta is not None:
        storage_meta = {
            "checkpoint_id": (
                None
                if meta.storage_meta.checkpoint_id is None
                else str(meta.storage_meta.checkpoint_id)
            ),
            "save_id": meta.storage_meta.save_id,
            "load_id": meta.storage_meta.load_id,
            "modules": list(meta.storage_meta.modules),
        }
    return {
        "version": meta.version,
        "storage_meta": storage_meta,
        "tensors": tensors,
        "bytes_entries": bytes_entries,
        "chunks": chunks,
        "storages": storages,
    }


def produce_case(name: str, state_dict: dict, planner=None) -> dict:
    with tempfile.TemporaryDirectory(prefix="rea-dcp-oracle-") as td:
        writer = FileSystemWriter(td, single_file_per_rank=True)
        dcp.save(
            state_dict,
            storage_writer=writer,
            planner=planner or DefaultSavePlanner(),
            checkpoint_id=td,
        )
        raw = Path(os.path.join(td, ".metadata")).read_bytes()
        meta = FileSystemReader(td).read_metadata()
        expected = serialize_metadata(meta)
        disk_meta = pickle.loads(raw)
        if expected["storage_meta"] is not None and disk_meta.storage_meta is not None:
            expected["storage_meta"]["load_id"] = disk_meta.storage_meta.load_id
        return {
            "name": name,
            "byte_length": len(raw),
            "metadata_base64": base64.b64encode(raw).decode("ascii"),
            "expected": expected,
        }


def build_oracle() -> dict:
    return {
        "torch_version": torch.__version__,
        "cases": [
            produce_case(
                "single-chunk",
                {
                    "encoder.weight": torch.zeros(4, 3, dtype=torch.float32),
                    "encoder.bias": torch.zeros(4, dtype=torch.bfloat16),
                    "scale": torch.tensor(1.0, dtype=torch.float16),
                    "empty": torch.zeros(0, 4, dtype=torch.int64),
                    "step": 7,
                },
            ),
            produce_case(
                "two-chunk",
                {
                    "sharded.weight": torch.zeros(4, 3, dtype=torch.float32),
                    "step": 3,
                },
                planner=TwoChunkSavePlanner(),
            ),
        ],
    }


def comparable_expected(expected: dict) -> dict:
    normalized = json.loads(json.dumps(expected))
    storage_meta = normalized.get("storage_meta")
    if isinstance(storage_meta, dict):
        for field in ("checkpoint_id", "save_id"):
            if storage_meta.get(field) is not None:
                storage_meta[field] = "<dynamic>"
    return normalized


def main() -> int:
    oracle = build_oracle()
    if "--check" in sys.argv[1:]:
        existing = json.loads(ORACLE.read_text("utf-8"))
        if len(existing["cases"]) != len(oracle["cases"]):
            print("oracle case count differs", file=sys.stderr)
            return 1
        for prev, curr in zip(existing["cases"], oracle["cases"]):
            if prev["name"] != curr["name"]:
                print(
                    f"oracle case name mismatch: {prev['name']} != {curr['name']}",
                    file=sys.stderr,
                )
                return 1
            prev_norm = comparable_expected(prev["expected"])
            curr_norm = comparable_expected(curr["expected"])
            for key in sorted(set(prev_norm) | set(curr_norm)):
                if prev_norm.get(key) != curr_norm.get(key):
                    print(f"mismatch in {prev['name']}.{key}", file=sys.stderr)
                    return 1
        print("oracle structural check passed")
        return 0
    ORACLE.write_text(json.dumps(oracle, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {ORACLE}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
