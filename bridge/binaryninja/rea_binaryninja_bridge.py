import codecs
import hashlib
import importlib.util
import json
import os
import re
import sys
import time
from bisect import bisect_left
from functools import cached_property
from itertools import chain, islice
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

MAX_REQUEST_BYTES = 1024 * 1024
DIGEST_CHUNK_BYTES = 1024 * 1024
JSON_CHUNK_CHARS = 4096
PROVENANCE = "binaryninja-function"
DEFAULT_NAME_PATTERN = re.compile(r"sub_[0-9a-f]+")
HEX_ADDRESS_PATTERN = re.compile(r"0[xX][0-9a-fA-F]+")

VIEW_TYPES_BY_FORMAT = {
    "pe": ("PE",),
    "elf": ("ELF",),
    "mach-o": ("Mach-O",),
}

STRING_ENCODINGS = {
    "AsciiString": ("ascii", 1),
    "Utf8String": ("utf-8", 1),
    "Utf16String": ("utf-16", 2),
    "Utf32String": ("utf-32", 4),
}

WIDE_STRING_MARKS = {
    "utf-16": ((codecs.BOM_UTF16_LE, "le"), (codecs.BOM_UTF16_BE, "be")),
    "utf-32": ((codecs.BOM_UTF32_LE, "le"), (codecs.BOM_UTF32_BE, "be")),
}

FUNCTION_FACETS = (
    "pseudocode",
    "assembly",
    "callers",
    "callees",
    "references",
    "blocks",
    "locals",
    "comments",
    "strings_names",
)


class BridgeError(Exception):
    def __init__(self, code: str, message: str, details: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


def hex_address(value: int) -> str:
    return "0x%x" % value


def parse_address(value: Any) -> int:
    if not isinstance(value, str) or HEX_ADDRESS_PATTERN.fullmatch(value) is None:
        raise BridgeError(
            "invalid_address",
            "Binary Ninja addresses must be 0x-prefixed hexadecimal strings",
            {"address": value if isinstance(value, str) else None},
        )
    return int(value, 16)


class ReplyBudget:
    def __init__(self, maximum: int):
        self.maximum = maximum
        self.remaining = maximum

    def check(self, size: int) -> None:
        if size > self.remaining:
            raise BridgeError(
                "reply_limit",
                "Binary Ninja reply exceeds the selected byte budget",
                {
                    "maximum_bytes": self.maximum,
                    "bytes_at_least": self.maximum - self.remaining + size,
                },
            )

    def charge(self, size: int) -> None:
        self.check(size)
        self.remaining -= size

    def address_map(self, entries: Iterable[Tuple[int, Any]]) -> Dict[int, Any]:
        result = {}
        size = 0
        for address, value in entries:
            if address not in result:
                size += len(hex_address(address)) + 2
                self.check(size)
            result[address] = value
        return result

    def merge_ranges(self, ranges: Iterable[Tuple[int, int]]) -> List[Tuple[int, int]]:
        merged: List[Tuple[int, int]] = []
        for start, end in ranges:
            if end <= start:
                continue
            first = bisect_left(merged, (start,))
            if first and merged[first - 1][1] >= start:
                first -= 1
            after = first
            while after < len(merged) and merged[after][0] <= end:
                start = min(start, merged[after][0])
                end = max(end, merged[after][1])
                after += 1
            if first == after:
                self.check((len(merged) + 1) * len('{"start":"0x0","end":"0x0"}'))
            merged[first:after] = [(start, end)]
        return merged

    def take(self, value: Any) -> None:
        if isinstance(value, str):
            if len(value) <= JSON_CHUNK_CHARS and len(value) + 2 <= self.remaining:
                self.charge(len(json.encoder.encode_basestring_ascii(value)))
                return
            self.charge(2 + len(value))
            for start in range(0, len(value), JSON_CHUNK_CHARS):
                part = value[start : start + JSON_CHUNK_CHARS]
                self.charge(len(json.encoder.encode_basestring_ascii(part)) - 2 - len(part))
        elif value is None or value is True:
            self.charge(4)
        elif value is False:
            self.charge(5)
        elif isinstance(value, int):
            self.charge(len(int.__repr__(value)))
        elif isinstance(value, dict):
            self.charge(2 + max(0, 2 * len(value) - 1))
            for key, item in value.items():
                self.take(key)
                self.take(item)
        elif isinstance(value, (list, tuple)):
            self.charge(2 + max(0, len(value) - 1))
            for item in value:
                self.take(item)
        else:
            self.charge(len(json.dumps(value, allow_nan=False)))

    def append(self, rows: List[Any], item: Any) -> None:
        self.take(item)
        rows.append(item)


class ProtocolWriter:
    def __init__(self) -> None:
        self._stream = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", newline="\n")
        sys.stdout = sys.stderr

    def send(self, frame: Dict[str, Any]) -> None:
        json.dump(frame, self._stream, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
        self._stream.write("\n")
        self._stream.flush()


def send_reply(writer: ProtocolWriter, frame: Dict[str, Any], maximum: int) -> None:
    try:
        ReplyBudget(maximum).take(frame)
    except BridgeError as failure:
        frame = {
            "id": frame["id"],
            "ok": False,
            "error": {"code": failure.code, "message": str(failure), "details": failure.details},
        }
    writer.send(frame)


class FunctionCallSites:
    def __init__(self, view: Any, function: Any, budget: ReplyBudget):
        self.view = view
        self.function = function
        self.budget = budget

    @cached_property
    def sites(self) -> Dict[int, Optional[Sequence[int]]]:
        return self.budget.address_map((site.address, None) for site in self.function.call_sites)

    def targets(self, source: int) -> Sequence[int]:
        if source not in self.sites:
            return ()
        targets = self.sites[source]
        if targets is None:
            targets = self.view.get_callees(source, self.function)
            self.sites[source] = targets
        return targets


class Session:
    def __init__(self, bn: Any) -> None:
        self.bn = bn
        self.budget = ReplyBudget(0)
        self.view: Any = None
        self._string_count: Optional[int] = None
        self.path: Optional[str] = None
        self.raw_sha256: Optional[str] = None
        self.raw_length: Optional[int] = None

    def open(self, params: Dict[str, Any]) -> Dict[str, Any]:
        if self.view is not None:
            raise BridgeError("already_open", "This bridge already serves a BinaryView")
        path = params.get("path")
        expected_digest = params.get("sha256")
        target_format = params.get("format")
        if not isinstance(path, str) or not isinstance(expected_digest, str):
            raise BridgeError("invalid_request", "open requires path and sha256 strings")
        view_types = VIEW_TYPES_BY_FORMAT.get(target_format)
        if view_types is None:
            raise BridgeError(
                "unsupported_format",
                "This bridge admits pe, elf and mach-o targets",
                {"format": target_format},
            )
        started = time.monotonic()
        try:
            view = self.bn.load(path, update_analysis=False)
        except Exception as cause:
            raise BridgeError(
                "load_failed",
                "Binary Ninja could not create a BinaryView for the target: %s" % cause,
                {"path": path},
            )
        if view is None:
            raise BridgeError("load_failed", "Binary Ninja returned no BinaryView", {"path": path})
        try:
            raw_sha256, raw_length = self._verify_identity(
                view, expected_digest, view_types, target_format
            )
            view.update_analysis_and_wait()
        except Exception:
            view.file.close()
            raise
        self.view = view
        self.path = path
        self.raw_sha256 = raw_sha256
        self.raw_length = raw_length
        overview = self.overview()
        overview["load_and_analysis_ms"] = int((time.monotonic() - started) * 1000)
        return overview

    def _verify_identity(
        self, view: Any, expected_digest: str, view_types: Sequence[str], target_format: str
    ) -> Tuple[str, int]:
        raw = view.parent_view
        if raw is None or raw.view_type != "Raw":
            raise BridgeError(
                "identity_unavailable",
                "Binary Ninja exposed no Raw parent view for the loaded file",
            )
        start, length = raw.start, raw.length
        digest = hashlib.sha256()
        offset = 0
        while offset < length:
            requested = min(DIGEST_CHUNK_BYTES, length - offset)
            chunk = raw.read(start + offset, requested)
            if not chunk or len(chunk) > requested:
                raise BridgeError(
                    "identity_unavailable",
                    "Binary Ninja could not read the complete Raw view",
                    {"raw_bytes": offset, "raw_length": length},
                )
            digest.update(chunk)
            offset += len(chunk)
        if (raw.start, raw.length) != (start, length):
            raise BridgeError(
                "identity_unavailable",
                "The Raw view address range changed during verification",
            )
        observed = digest.hexdigest()
        if observed != expected_digest.lower():
            raise BridgeError(
                "digest_mismatch",
                "The bytes Binary Ninja loaded do not match the admitted target digest",
                {
                    "expected_sha256": expected_digest.lower(),
                    "observed_sha256": observed,
                    "raw_bytes": offset,
                },
            )
        if view.view_type not in view_types:
            raise BridgeError(
                "view_type_mismatch",
                "Binary Ninja loaded the file as %s; REA admitted it as %s"
                % (view.view_type, target_format),
                {"view_type": view.view_type, "format": target_format},
            )
        return observed, length

    def close(self) -> Dict[str, Any]:
        if self.view is None:
            return {"closed": False}
        view = self.view
        view.file.close()
        self.view = None
        self._string_count = None
        return {"closed": True}

    def require_view(self) -> Any:
        if self.view is None:
            raise BridgeError("not_open", "No BinaryView is open; send open first")
        return self.view

    def overview(self) -> Dict[str, Any]:
        view = self.require_view()
        info = view.analysis_info
        return {
            "path": self.path,
            "view_type": view.view_type,
            "raw_sha256": self.raw_sha256,
            "raw_length": self.raw_length,
            "architecture": view.arch.name if view.arch is not None else None,
            "platform": view.platform.name if view.platform is not None else None,
            "entry_point": hex_address(view.entry_point),
            "start": hex_address(view.start),
            "end": hex_address(view.end),
            "length": view.length,
            "address_size": view.address_size,
            "endianness": _view_endianness(view),
            "analysis_state": _analysis_state_name(self.bn, info.state),
            "function_count": len(view.functions),
            "segment_count": len(view.segments),
            "has_symbols": bool(view.has_symbols),
            "relocatable": bool(view.relocatable),
            "core_version": self.bn.core_version(),
        }

    def health(self) -> Dict[str, Any]:
        result: Dict[str, Any] = {
            "open": self.view is not None,
            "core_version": self.bn.core_version(),
        }
        if self.view is not None:
            result["analysis_state"] = _analysis_state_name(self.bn, self.view.analysis_info.state)
            result["path"] = self.path
            if self._string_count is None:
                self._string_count = len(self.view.strings)
            result["string_count"] = self._string_count
        return result

    def functions(self) -> List[Dict[str, Any]]:
        view = self.require_view()
        items = []
        for function in view.functions:
            self.budget.append(items, self._identity(function))
        items.sort(key=lambda item: int(item["address"], 16))
        return items

    def strings(self, params: Dict[str, Any]) -> List[Dict[str, Any]]:
        view = self.require_view()
        address = params.get("address")
        selected = None if address is None else parse_address(address)
        items = []
        strings = view.strings
        self._string_count = len(strings)
        for string in strings:
            if selected is not None and string.start != selected:
                continue
            self.budget.append(items, self._string(string))
        items.sort(key=lambda item: int(item["address"], 16))
        return items

    def xrefs(self, params: Dict[str, Any]) -> Dict[str, Any]:
        view = self.require_view()
        address = parse_address(params.get("address"))
        code = []
        for reference in view.get_code_refs(address):
            self.budget.append(
                code,
                {
                    "address": hex_address(reference.address),
                    "function": None
                    if reference.function is None
                    else hex_address(reference.function.start),
                },
            )
        data = []
        for source in view.get_data_refs(address):
            self.budget.append(data, hex_address(source))
        code.sort(key=lambda item: int(item["address"], 16))
        data.sort(key=lambda item: int(item, 16))
        return {"address": hex_address(address), "code": code, "data": data}

    def containing(self, params: Dict[str, Any]) -> Dict[str, Any]:
        view = self.require_view()
        address = parse_address(params.get("address"))
        functions = []
        for function in view.get_functions_containing(address):
            self.budget.append(functions, self._identity(function))
        functions.sort(key=lambda f: int(f["address"], 16))
        return {
            "address": hex_address(address),
            "in_segment": view.get_segment_at(address) is not None,
            "functions": functions,
        }

    def function(self, params: Dict[str, Any]) -> Dict[str, Any]:
        facets = params.get("facets", [])
        if not isinstance(facets, list) or any(f not in FUNCTION_FACETS for f in facets):
            raise BridgeError(
                "invalid_request",
                "function facets must name %s" % ", ".join(FUNCTION_FACETS),
            )
        wanted = set(facets)
        selector = params.get("procedure")
        address, function = self._resolve(selector, allow_reference_target=wanted == {"callers"})
        if function is None:
            return self._reference_callers(address, selector)
        ranges = self._ranges(function)
        result: Dict[str, Any] = {"procedure": self._identity(function, ranges)}
        self.budget.take(result["procedure"])
        if "pseudocode" in wanted:
            lines, header = self._pseudocode(function)
            result["signature"] = header
            result["pseudocode"] = lines
        if "assembly" in wanted:
            result["assembly"] = self._assembly(function)
        if "callers" in wanted:
            result["callers"] = self._callers(
                (site.address, site.function) for site in function.caller_sites
            )
        calls = FunctionCallSites(self.require_view(), function, self.budget)
        if "callees" in wanted:
            result["callees"] = self._callees(calls)
        if "blocks" in wanted:
            result["basic_blocks"] = self._blocks(function)
        if "locals" in wanted:
            result["locals"] = self._locals(function)
        if "comments" in wanted:
            result["comments"] = self._comments(function)
        if "references" in wanted or "strings_names" in wanted:
            incoming, outgoing, owners = self._references(
                function, calls, ranges, result["procedure"]
            )
            if "references" in wanted:
                result["reference_functions"] = owners
                result["incoming_references"] = incoming
                result["outgoing_references"] = outgoing
            if "strings_names" in wanted:
                strings, names = self._referenced_values(function, outgoing)
                result["referenced_strings"] = strings
                result["referenced_names"] = names
        return result

    def _resolve(self, selector: Any, *, allow_reference_target: bool) -> Tuple[int, Any]:
        view = self.require_view()
        if not isinstance(selector, str) or selector == "":
            raise BridgeError("invalid_request", "procedure must be a name or 0x address")
        if HEX_ADDRESS_PATTERN.fullmatch(selector) is not None:
            address = int(selector, 16)
            function = view.get_function_at(address)
            if function is None and not allow_reference_target:
                raise BridgeError(
                    "function_not_found",
                    "No Binary Ninja function starts at this address",
                    {"procedure": selector, "address": hex_address(address)},
                )
            return address, function

        def candidates() -> Iterable[Tuple[int, Any]]:
            found = False
            for function in view.functions:
                symbol = function.symbol
                if selector == function.name or (
                    symbol is not None
                    and selector in (symbol.short_name, symbol.full_name, symbol.raw_name)
                ):
                    found = True
                    yield function.start, function
            if not found and allow_reference_target:
                for lookup in (view.get_symbols_by_name, view.get_symbols_by_raw_name):
                    for symbol in lookup(selector):
                        if selector in (symbol.short_name, symbol.full_name, symbol.raw_name):
                            yield symbol.address, view.get_function_at(symbol.address)

        matches = self.budget.address_map(candidates())
        if len(matches) == 1:
            return next(iter(matches.items()))
        if not matches:
            raise BridgeError(
                "function_not_found",
                "No Binary Ninja function has this exact name",
                {"procedure": selector},
            )
        raise BridgeError(
            "function_ambiguous",
            "Several Binary Ninja entries share this name. Select an address.",
            {
                "procedure": selector,
                "candidates": [hex_address(start) for start in sorted(matches)],
            },
        )

    def _ranges(self, function: Any) -> List[Tuple[int, int]]:
        return self.budget.merge_ranges((r.start, r.end) for r in function.address_ranges)

    def _identity(
        self, function: Any, ranges: Optional[List[Tuple[int, int]]] = None
    ) -> Dict[str, Any]:
        symbol = function.symbol
        if ranges is None:
            ranges = self._ranges(function)
        total = sum(end - start for start, end in ranges)
        callee_addresses = list(islice(function.callee_addresses, 2)) if function.is_thunk else []
        return {
            "address": hex_address(function.start),
            "name": function.name,
            "symbol": None if symbol is None else self._symbol(symbol),
            "thunk": bool(function.is_thunk),
            "thunk_target": hex_address(callee_addresses[0])
            if function.is_thunk and len(callee_addresses) == 1
            else None,
            "external": self._external(function),
            "body": {
                "ranges": [
                    {"start": hex_address(start), "end": hex_address(end - 1)}
                    for start, end in ranges
                ],
                "total_bytes": total,
                "span_bytes": (ranges[-1][1] - ranges[0][0]) if ranges else 0,
                "contains_entry": any(start <= function.start < end for start, end in ranges),
            },
        }

    def _symbol(self, symbol: Any) -> Dict[str, Any]:
        symbol_type = _enum_name(symbol.type)
        auto = bool(symbol.auto)
        if not auto:
            source = "user_defined"
        elif symbol_type in ("ImportedFunctionSymbol", "ImportAddressSymbol", "ImportedDataSymbol"):
            source = "imported"
        elif DEFAULT_NAME_PATTERN.fullmatch(symbol.short_name) is not None:
            source = "default"
        else:
            source = "analysis"
        return {
            "type": symbol_type,
            "auto": auto,
            "source": source,
            "external": symbol_type
            in (
                "ImportedFunctionSymbol",
                "ImportAddressSymbol",
                "ImportedDataSymbol",
                "ExternalSymbol",
            ),
            "short_name": symbol.short_name,
            "full_name": symbol.full_name,
            "raw_name": symbol.raw_name,
        }

    def _external(self, function: Any) -> bool:
        symbol = function.symbol
        if symbol is not None and _enum_name(symbol.type) in (
            "ImportedFunctionSymbol",
            "ExternalSymbol",
        ):
            return True
        view = self.require_view()
        for section in view.get_sections_at(function.start):
            if _enum_name(section.semantics) == "ExternalSectionSemantics":
                return True
        return False

    def _pseudocode(self, function: Any) -> Tuple[List[str], Optional[str]]:
        bn = self.bn
        view = self.require_view()
        settings = bn.DisassemblySettings()
        settings.set_option(bn.enums.DisassemblyOption.ShowAddress, False)
        settings.set_option(bn.enums.DisassemblyOption.WaitForIL, True)
        linear = bn.LinearViewObject.single_function_language_representation(function, settings)
        header = None
        lines = []
        for line in _linear_lines(bn, view, linear):
            text = str(line)
            if _enum_name(line.type) == "FunctionHeaderLineType" and header is None:
                header = text.strip()
            self.budget.append(lines, text.rstrip())
        while lines and lines[0] == "":
            lines.pop(0)
        while lines and lines[-1] == "":
            lines.pop()
        return lines, header

    def _assembly(self, function: Any) -> List[Dict[str, Any]]:
        instructions = []
        for tokens, address in function.instructions:
            self.budget.append(
                instructions,
                {
                    "address": hex_address(address),
                    "text": "".join(str(token) for token in tokens).rstrip(),
                },
            )
        instructions.sort(key=lambda item: int(item["address"], 16))
        return instructions

    def _reference_callers(self, address: int, selector: str) -> Dict[str, Any]:
        view = self.require_view()
        target = self._callee_target(address)
        self.budget.take(target)

        def sites() -> Iterable[Tuple[int, Any]]:
            observed = target["kind"] == "symbol"
            for lookup in (view.get_callers, view.get_code_refs):
                for ref in lookup(address):
                    observed = True
                    if ref.function is not None:
                        yield ref.address, ref.function
                    else:
                        for owner in view.get_functions_containing(ref.address):
                            yield ref.address, owner
            for source in view.get_data_refs(address):
                observed = True
                for owner in view.get_functions_containing(source):
                    yield source, owner
            if not observed:
                raise BridgeError(
                    "function_not_found",
                    "Binary Ninja has no function, symbol or references at this address",
                    {"procedure": selector, "address": hex_address(address)},
                )

        return {"target": target, "callers": self._callers(sites())}

    def _callers(self, sites: Iterable[Tuple[int, Any]]) -> List[Dict[str, Any]]:
        callers = {}
        for address, caller in sites:
            if caller is None:
                continue
            if caller.start not in callers:
                identity = self._identity(caller)
                self.budget.take(identity)
                callers[caller.start] = (identity, set())
            sources = callers[caller.start][1]
            if address not in sources:
                self.budget.take(hex_address(address))
                sources.add(address)
        return [
            {"procedure": identity, "sites": [hex_address(site) for site in sorted(sources)]}
            for _, (identity, sources) in sorted(callers.items())
        ]

    def _callees(self, calls: FunctionCallSites) -> Dict[str, Any]:
        resolved = {}
        unresolved = []
        for source in calls.sites:
            targets = calls.targets(source)
            if not targets:
                self.budget.append(unresolved, hex_address(source))
                continue
            for target in targets:
                entry = resolved.get(target)
                if entry is None:
                    entry = {"target": self._callee_target(target), "sites": []}
                    self.budget.take(entry["target"])
                    resolved[target] = entry
                self.budget.append(entry["sites"], hex_address(source))
        return {
            "resolved": [resolved[target] for target in sorted(resolved)],
            "unresolved_sites": sorted(unresolved, key=lambda a: int(a, 16)),
        }

    def _callee_target(self, address: int) -> Dict[str, Any]:
        view = self.require_view()
        function = view.get_function_at(address)
        if function is not None:
            return {"kind": "function", "procedure": self._identity(function)}
        symbol = view.get_symbol_at(address)
        return {
            "kind": "symbol" if symbol is not None else "address",
            "address": hex_address(address),
            "name": None if symbol is None else symbol.short_name,
            "symbol": None if symbol is None else self._symbol(symbol),
        }

    def _blocks(self, function: Any) -> List[Dict[str, Any]]:
        blocks = []
        for block in function.basic_blocks:
            successors = self.budget.address_map(
                (edge.target.start, None)
                for edge in block.outgoing_edges
                if edge.target is not None
            )
            self.budget.append(
                blocks,
                {
                    "start": hex_address(block.start),
                    "end": hex_address(block.end - 1)
                    if block.end > block.start
                    else hex_address(block.start),
                    "successors": [hex_address(target) for target in sorted(successors)],
                },
            )
        blocks.sort(key=lambda item: int(item["start"], 16))
        return blocks

    def _locals(self, function: Any) -> List[Dict[str, Any]]:
        variables = []
        for variable in function.vars:
            source = _enum_name(variable.source_type)
            self.budget.append(
                variables,
                {
                    "name": variable.name,
                    "type": str(variable.type),
                    "source_type": source,
                    "storage": int(variable.storage),
                },
            )
        return variables

    def _comments(self, function: Any) -> List[Dict[str, Any]]:
        comments = []
        if function.comment:
            self.budget.append(
                comments, {"address": hex_address(function.start), "text": function.comment}
            )
        for address, text in function.comments.items():
            self.budget.append(comments, {"address": hex_address(address), "text": text})
        comments.sort(key=lambda item: int(item["address"], 16))
        return comments

    def _references(
        self,
        function: Any,
        calls: FunctionCallSites,
        ranges: List[Tuple[int, int]],
        procedure: Dict[str, Any],
    ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
        view = self.require_view()

        def inside(address: int) -> bool:
            return any(start <= address < end for start, end in ranges)

        owners = []
        indexes = {}
        sizes = []
        containing_ids: Dict[int, Optional[int]] = {}

        def owner_id(owner: Any) -> int:
            if owner not in indexes:
                index = len(owners)
                identity = procedure if owner is function else self._identity(owner)
                before = self.budget.remaining
                self.budget.append(owners, identity)
                indexes[owner] = index
                sizes.append(before - self.budget.remaining)
            return indexes[owner]

        def containing(address: int) -> Optional[int]:
            if address not in containing_ids:
                owner = min(
                    view.get_functions_containing(address), key=lambda f: f.start, default=None
                )
                containing_ids[address] = owner_id(owner) if owner is not None else None
            return containing_ids[address]

        def record(
            edges: dict,
            source: int,
            target: int,
            category: str,
            src: Optional[int],
            dst: Optional[int],
        ) -> None:
            key = (source, target, category)
            if key in edges:
                return
            edge = {
                "source": hex_address(source),
                "target": hex_address(target),
                "category": category,
                "source_function": src,
                "target_function": dst,
            }
            self.budget.take(edge)
            for index in (src, dst):
                if index is not None:
                    self.budget.charge(sizes[index])
            edges[key] = edge

        this_identity = owner_id(function)

        incoming = {}
        starts = (block.start for block in function.basic_blocks if block.start != function.start)
        for target in chain((function.start,), starts):
            for reference in view.get_code_refs(target):
                if inside(reference.address):
                    if (
                        reference.function != function
                        or target != function.start
                        or target not in calls.targets(reference.address)
                    ):
                        continue
                    is_call = True
                else:
                    is_call = reference.function is not None and target in view.get_callees(
                        reference.address, reference.function
                    )
                source_id = (
                    owner_id(reference.function)
                    if reference.function is not None
                    else containing(reference.address)
                )
                record(
                    incoming,
                    reference.address,
                    target,
                    "call" if is_call else "code",
                    source_id,
                    this_identity,
                )
            for source in view.get_data_refs(target):
                if inside(source):
                    continue
                record(incoming, source, target, "data", containing(source), this_identity)
        outgoing = {}
        for _tokens, address in function.instructions:
            for target in view.get_code_refs_from(address, function):
                is_call = target in calls.targets(address)
                if inside(target) and not (target == function.start and is_call):
                    continue
                target_id = this_identity if target == function.start else containing(target)
                record(
                    outgoing,
                    address,
                    target,
                    "call" if is_call else "code",
                    this_identity,
                    target_id,
                )
            for target in view.get_data_refs_from(address):
                if inside(target):
                    continue
                record(outgoing, address, target, "data", this_identity, containing(target))
        return (
            [incoming[key] for key in sorted(incoming)],
            [outgoing[key] for key in sorted(outgoing)],
            owners,
        )

    def _referenced_values(
        self, function: Any, outgoing: List[Dict[str, Any]]
    ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        view = self.require_view()
        strings = []
        names = []
        for edge in outgoing:
            target = int(edge["target"], 16)
            string = view.get_string_at(target)
            if string is not None and string.start == target:
                item = self._string(string)
                item["source_address"] = edge["source"]
                self.budget.append(strings, item)
                continue
            if view.get_function_at(target) is not None:
                continue
            symbol = view.get_symbol_at(target)
            if symbol is not None:
                self.budget.append(
                    names,
                    {
                        "address": hex_address(target),
                        "value": symbol.short_name,
                        "source_address": edge["source"],
                    },
                )
        return strings, names

    def _string(self, string: Any) -> Dict[str, Any]:
        string_type = _enum_name(string.type)
        encoding, unit_bytes = STRING_ENCODINGS.get(string_type, (None, 1))
        length = int(string.length)
        minimum_json_bytes = length // unit_bytes
        if minimum_json_bytes > self.budget.remaining:
            self.budget.charge(minimum_json_bytes)
        raw = string.raw
        if len(raw) != length:
            raise BridgeError(
                "incomplete_string",
                "Binary Ninja returned a different byte count for a detected string",
                {
                    "address": hex_address(string.start),
                    "expected_bytes": length,
                    "observed_bytes": len(raw),
                },
            )
        item: Dict[str, Any] = {
            "address": hex_address(string.start),
            "type": string_type,
            "encoding": encoding,
            "byte_length": length,
        }
        offset = 0
        if encoding in WIDE_STRING_MARKS:
            encoding, offset = _wide_string_codec(encoding, raw, self.require_view())
            if encoding is not None:
                item["encoding"] = encoding
                item["byte_order_source"] = "bom" if offset else "view"
        if encoding is None:
            item["decoding_failure"] = (
                "Unknown byte order for a wide string without a byte-order mark"
                if unit_bytes > 1
                else "Unrecognized string type"
            )
        else:
            try:
                item["value"] = (
                    codecs.decode(memoryview(raw)[offset:], encoding)
                    if offset
                    else raw.decode(encoding)
                )
                return item
            except UnicodeError as cause:
                item["decoding_failure"] = str(cause)
        item["value"] = raw.decode("latin-1")
        return item


def _enum_name(value: Any) -> str:
    name = getattr(value, "name", None)
    return name if isinstance(name, str) else str(value)


def _view_endianness(view: Any) -> str:
    return _enum_name(getattr(view, "endianness", "Unknown"))


def _wide_string_codec(encoding: str, raw: bytes, view: Any) -> Tuple[Optional[str], int]:
    for mark, suffix in WIDE_STRING_MARKS[encoding]:
        if raw.startswith(mark):
            return f"{encoding}-{suffix}", len(mark)
    order = _view_endianness(view)
    suffix = {"LittleEndian": "le", "BigEndian": "be"}.get(order)
    return (f"{encoding}-{suffix}" if suffix else None), 0


def _analysis_state_name(bn: Any, value: Any) -> str:
    try:
        return _enum_name(bn.enums.AnalysisState(value))
    except (ValueError, AttributeError):
        return _enum_name(value)


def _linear_lines(bn: Any, view: Any, linear: Any) -> Iterable[Any]:
    cursor = bn.LinearViewCursor(linear)
    cursor.seek_to_begin()
    while not cursor.after_end:
        chunk = view.get_next_linear_disassembly_lines(cursor)
        if not chunk:
            break
        yield from chunk


def ready_frame(bn: Any, api_dir: str) -> Dict[str, Any]:
    return {
        "event": "ready",
        "core_version": bn.core_version(),
        "build_id": bn.core_build_id(),
        "product": bn.core_product(),
        "product_type": bn.core_product_type(),
        "license_count": bn.core_license_count(),
        "ui_enabled": bool(bn.core_ui_enabled()),
        "python_version": sys.version.split()[0],
        "api_dir": api_dir,
        "user_plugins_disabled": os.environ.get("BN_DISABLE_USER_PLUGINS") == "1",
        "user_settings_disabled": os.environ.get("BN_DISABLE_USER_SETTINGS") == "1",
        "pid": os.getpid(),
        "max_request_bytes": MAX_REQUEST_BYTES,
        "repository_plugins_disabled": os.environ.get("BN_DISABLE_REPOSITORY_PLUGINS") == "1",
    }


def dispatch(session: Session, op: str, params: Dict[str, Any]) -> Any:
    if op == "open":
        return session.open(params)
    if op == "health":
        return session.health()
    if op == "overview":
        return session.overview()
    if op == "functions":
        return session.functions()
    if op == "function":
        return session.function(params)
    if op == "strings":
        return session.strings(params)
    if op == "xrefs":
        return session.xrefs(params)
    if op == "containing":
        return session.containing(params)
    if op == "close":
        return session.close()
    raise BridgeError("unknown_operation", "Unknown bridge operation", {"op": op})


def startup_failure(writer: ProtocolWriter, api_dir: str, code: str, cause: Exception) -> int:
    writer.send(
        {
            "event": "fatal",
            "code": code,
            "message": "%s: %s" % (type(cause).__name__, cause),
            "api_dir": api_dir,
        }
    )
    return 3


def serve(bn: Any, api_dir: str, stdin: Any, writer: ProtocolWriter) -> int:
    try:
        ready = ready_frame(bn, api_dir)
    except Exception as cause:
        return startup_failure(writer, api_dir, "initialization_failed", cause)
    session = Session(bn)
    try:
        writer.send(ready)
        return read_requests(session, stdin, writer)
    finally:
        session.close()


def read_requests(session: Session, stdin: Any, writer: ProtocolWriter) -> int:
    while True:
        raw_line = stdin.readline(MAX_REQUEST_BYTES + 2)
        if not raw_line:
            break
        line = raw_line.rstrip("\n").rstrip("\r")
        if line == "":
            continue
        if len(line.encode("utf-8")) > MAX_REQUEST_BYTES:
            while raw_line and not raw_line.endswith("\n"):
                raw_line = stdin.readline(MAX_REQUEST_BYTES + 2)
            writer.send(
                {
                    "id": None,
                    "ok": False,
                    "error": {
                        "code": "invalid_request",
                        "message": "request exceeds %d bytes" % MAX_REQUEST_BYTES,
                    },
                }
            )
            continue
        try:
            request = json.loads(line)
        except ValueError:
            writer.send(
                {
                    "id": None,
                    "ok": False,
                    "error": {"code": "invalid_request", "message": "request is not a JSON object"},
                }
            )
            continue
        request_id = request.get("id") if isinstance(request, dict) else None
        op = request.get("op") if isinstance(request, dict) else None
        params = request.get("params", {}) if isinstance(request, dict) else {}
        if not isinstance(op, str) or not isinstance(params, dict):
            writer.send(
                {
                    "id": request_id,
                    "ok": False,
                    "error": {
                        "code": "invalid_request",
                        "message": "request needs an op string and params object",
                    },
                }
            )
            continue
        maximum = request.get("max_reply_bytes")
        if type(maximum) is not int or maximum <= 0:
            writer.send(
                {
                    "id": request_id,
                    "ok": False,
                    "error": {
                        "code": "invalid_request",
                        "message": "missing positive max_reply_bytes",
                    },
                }
            )
            continue
        session.budget = ReplyBudget(maximum)
        try:
            frame = {"id": request_id, "ok": True, "result": dispatch(session, op, params)}
        except BridgeError as failure:
            frame = {
                "id": request_id,
                "ok": False,
                "error": {
                    "code": failure.code,
                    "message": str(failure),
                    "details": failure.details,
                },
            }
        except Exception as cause:
            frame = {
                "id": request_id,
                "ok": False,
                "error": {
                    "code": "internal",
                    "message": "%s: %s" % (type(cause).__name__, cause),
                    "details": {"op": op},
                },
            }
        send_reply(writer, frame, maximum)
        del frame
        if op == "close":
            return 0
    return 0


def main(argv: Sequence[str]) -> int:
    if len(argv) != 3 or argv[1] != "--api-dir":
        sys.stderr.write(
            "usage: rea_binaryninja_bridge.py --api-dir <binaryninja python directory>\n"
        )
        return 2
    api_dir = argv[2]
    writer = ProtocolWriter()
    sys.path.insert(0, api_dir)
    try:
        expected = os.path.join(api_dir, "binaryninja", "__init__.py")
        spec = importlib.util.find_spec("binaryninja")
        if (
            spec is None
            or spec.origin is None
            or not os.path.isfile(expected)
            or not os.path.samefile(spec.origin, expected)
        ):
            raise ImportError("Python did not select the Binary Ninja API at %s" % expected)
        import binaryninja as bn
    except Exception as cause:
        return startup_failure(writer, api_dir, "import_failed", cause)
    try:
        bn.disable_default_log()
        bn.log_to_stderr(bn.LogLevel.WarningLog)
    except Exception as cause:
        sys.stderr.write("REA bridge could not redirect Binary Ninja logging: %s\n" % cause)
    try:
        return serve(bn, api_dir, sys.stdin, writer)
    except BrokenPipeError:
        return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
