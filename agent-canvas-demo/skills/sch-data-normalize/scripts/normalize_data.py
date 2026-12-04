#!/usr/bin/env python3
from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import posixpath
import re
import shutil
import struct
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from xml.etree import ElementTree as ET

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

SUPPORTED_SUFFIXES = {".csv", ".tsv", ".txt", ".dat", ".xlsx", ".xls"}
MAX_SOURCE_BYTES = 100 * 1024 * 1024
MAX_XLSX_UNCOMPRESSED_BYTES = 300 * 1024 * 1024
MAX_XLSX_ENTRIES = 4096
MAX_ROWS = 250_000
MAX_COLUMNS = 4096
MAX_CELLS = 2_000_000
XML_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
XML_REL_DOC = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
XML_REL_PKG = "http://schemas.openxmlformats.org/package/2006/relationships"
CELL_REF = re.compile(r"^([A-Za-z]+)([0-9]+)$")
NUMBER = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?%?$")


def load_input(value: str) -> dict:
    if not value:
        return {}
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        candidate = Path(value)
        if not candidate.exists():
            raise ValueError("input must be JSON or a path to a JSON file")
        parsed = json.loads(candidate.read_text(encoding="utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("input must be a JSON object")
    return parsed


def inside(root: Path, target: Path) -> bool:
    try:
        target.relative_to(root)
        return True
    except ValueError:
        return False


def safe_source(root: Path, value: object) -> Path:
    text = str(value or "").strip()
    if not text:
        raise ValueError("data_path is required")
    candidate = Path(text)
    target = (candidate if candidate.is_absolute() else root / candidate).resolve()
    if not inside(root, target) or not target.is_file():
        raise ValueError("data_path must be an existing file inside the authorized workspace")
    if target.suffix.lower() not in SUPPORTED_SUFFIXES:
        raise ValueError("supported data formats are CSV, TSV, TXT, DAT, XLS, and XLSX")
    size = target.stat().st_size
    if size > MAX_SOURCE_BYTES:
        raise ValueError(f"source file exceeds the {MAX_SOURCE_BYTES // (1024 * 1024)} MB limit")
    return target


def safe_output_root(root: Path, value: object) -> tuple[str, Path]:
    relative = str(value or "Materials").replace("\\", "/").strip("/")
    if not relative or relative in {".", ".."} or any(part in {"", ".", ".."} for part in relative.split("/")):
        raise ValueError("output_root must be a relative vault folder")
    target = (root / relative / "_normalized").resolve()
    if not inside(root, target):
        raise ValueError("output_root must remain inside the authorized workspace")
    return relative, target


def relative(root: Path, target: Path) -> str:
    return str(target.relative_to(root)).replace("\\", "/")


def sha256_bytes(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def decode_text(raw: bytes) -> tuple[str, str]:
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16"), "UTF-16"
    for encoding, label in (("utf-8-sig", "UTF-8"), ("utf-8", "UTF-8"), ("gb18030", "GB18030"), ("gbk", "GBK")):
        try:
            return raw.decode(encoding), label
        except UnicodeDecodeError:
            continue
    raise ValueError("text encoding is unsupported; use UTF-8, UTF-16 BOM, GB18030, or GBK")


def delimiter_value(value: object) -> str:
    name = str(value or "auto").strip().lower()
    aliases = {
        "auto": "auto", "comma": ",", ",": ",", "tab": "\t", "\\t": "\t",
        "semicolon": ";", ";": ";", "pipe": "|", "|": "|", "whitespace": "whitespace",
    }
    if name not in aliases:
        raise ValueError("delimiter must be auto, comma, tab, semicolon, pipe, or whitespace")
    return aliases[name]


def detect_delimiter(text: str, suffix: str, requested: object) -> str:
    selected = delimiter_value(requested)
    if selected != "auto":
        return selected
    sample = "\n".join(line for line in text.splitlines()[:80] if line.strip())[:16384]
    try:
        detected = csv.Sniffer().sniff(sample, delimiters=",\t;|").delimiter
        if detected in {",", "\t", ";", "|"}:
            return detected
    except csv.Error:
        pass
    preferred = "\t" if suffix == ".tsv" else ","
    if preferred in sample:
        return preferred
    candidates = [(char, sample.count(char)) for char in ("\t", ";", "|", ",")]
    best, count = max(candidates, key=lambda item: item[1])
    if count:
        return best
    nonempty = [line.strip() for line in text.splitlines() if line.strip()][:20]
    if nonempty and all(len(re.split(r"\s+", line)) >= 2 for line in nonempty):
        return "whitespace"
    return preferred


def parse_delimited(text: str, delimiter: str) -> list[tuple[int, list[str]]]:
    if delimiter == "whitespace":
        return [(index, re.split(r"\s+", line.strip())) for index, line in enumerate(text.splitlines(), 1) if line.strip()]
    reader = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter)
    rows = []
    for index, row in enumerate(reader, 1):
        if any(str(cell).strip() for cell in row):
            rows.append((index, [str(cell) for cell in row]))
        if len(rows) > MAX_ROWS:
            raise ValueError(f"table exceeds the {MAX_ROWS} row limit")
    return rows


def qname(namespace: str, name: str) -> str:
    return f"{{{namespace}}}{name}"


def safe_xlsx_archive(source: Path | io.BytesIO) -> zipfile.ZipFile:
    try:
        archive = zipfile.ZipFile(source)
    except zipfile.BadZipFile as error:
        raise ValueError("XLSX container is invalid or corrupt") from error
    entries = archive.infolist()
    if len(entries) > MAX_XLSX_ENTRIES:
        archive.close()
        raise ValueError("XLSX contains too many archive entries")
    if sum(item.file_size for item in entries) > MAX_XLSX_UNCOMPRESSED_BYTES:
        archive.close()
        raise ValueError("XLSX uncompressed content exceeds the safety limit")
    names = set(archive.namelist())
    if "xl/workbook.xml" not in names or "xl/_rels/workbook.xml.rels" not in names:
        archive.close()
        raise ValueError("XLSX is missing workbook metadata")
    return archive


def workbook_sheets(archive: zipfile.ZipFile) -> list[dict]:
    workbook = ET.fromstring(archive.read("xl/workbook.xml"))
    rel_root = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
    relations = {
        node.attrib.get("Id", ""): node.attrib.get("Target", "")
        for node in rel_root.findall(qname(XML_REL_PKG, "Relationship"))
    }
    sheets = []
    sheets_node = workbook.find(qname(XML_MAIN, "sheets"))
    if sheets_node is None:
        return sheets
    for index, node in enumerate(sheets_node.findall(qname(XML_MAIN, "sheet")), 1):
        rel_id = node.attrib.get(qname(XML_REL_DOC, "id"), "")
        target = relations.get(rel_id, "")
        if not target:
            continue
        archive_path = posixpath.normpath(posixpath.join("xl", target)).lstrip("/")
        if not archive_path.startswith("xl/") or archive_path not in archive.namelist():
            raise ValueError(f"worksheet relationship for {node.attrib.get('name', index)} is invalid")
        sheets.append({
            "index": index,
            "name": node.attrib.get("name", f"Sheet{index}"),
            "state": node.attrib.get("state", "visible"),
            "path": archive_path,
        })
    return sheets


def select_sheet(sheets: list[dict], requested: object) -> dict:
    if not sheets:
        raise ValueError("XLSX contains no worksheets")
    if requested is not None and str(requested).strip() != "":
        if isinstance(requested, int) or str(requested).strip().isdigit():
            index = int(requested)
            match = next((sheet for sheet in sheets if sheet["index"] == index), None)
        else:
            name = str(requested).strip()
            match = next((sheet for sheet in sheets if sheet["name"] == name), None)
        if match is None:
            available = ", ".join(f"{sheet['index']}:{sheet['name']}" for sheet in sheets)
            raise ValueError(f"sheet not found; available sheets: {available}")
        return match
    visible = [sheet for sheet in sheets if sheet["state"] == "visible"]
    if len(visible) == 1:
        return visible[0]
    available = ", ".join(f"{sheet['index']}:{sheet['name']} ({sheet['state']})" for sheet in sheets)
    raise ValueError(f"sheet is required because the workbook has multiple visible sheets: {available}")


def shared_strings(archive: zipfile.ZipFile) -> list[str]:
    if "xl/sharedStrings.xml" not in archive.namelist():
        return []
    root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
    return ["".join(node.text or "" for node in item.iter(qname(XML_MAIN, "t"))) for item in root.findall(qname(XML_MAIN, "si"))]


def column_index(cell_reference: str, fallback: int) -> int:
    match = CELL_REF.match(cell_reference or "")
    if not match:
        return fallback
    result = 0
    for char in match.group(1).upper():
        result = result * 26 + ord(char) - 64
    return result - 1


def cell_value(cell: ET.Element, strings: list[str], formula_mode: str, counters: dict) -> str:
    kind = cell.attrib.get("t", "n")
    formula = cell.find(qname(XML_MAIN, "f"))
    value_node = cell.find(qname(XML_MAIN, "v"))
    if formula is not None:
        counters["formula_cells"] += 1
        if formula_mode == "reject":
            raise ValueError("worksheet contains formulas and formula_mode is reject")
        if formula_mode == "formula_text":
            counters["formula_text_cells"] += 1
            return "'=" + (formula.text or "")
        if value_node is None:
            counters["missing_formula_cache"] += 1
            return ""
    if kind == "inlineStr":
        inline = cell.find(qname(XML_MAIN, "is"))
        return "" if inline is None else "".join(node.text or "" for node in inline.iter(qname(XML_MAIN, "t")))
    raw = "" if value_node is None else (value_node.text or "")
    if kind == "s":
        try:
            return strings[int(raw)]
        except (ValueError, IndexError):
            raise ValueError("XLSX shared-string index is invalid")
    if kind == "b":
        return "TRUE" if raw == "1" else "FALSE"
    if kind == "e":
        return f"#{raw or 'ERROR'}"
    return raw


def parse_xlsx_sheet(archive: zipfile.ZipFile, sheet: dict, formula_mode: str) -> tuple[list[tuple[int, list[str]]], dict]:
    root = ET.fromstring(archive.read(sheet["path"]))
    strings = shared_strings(archive)
    counters = {"formula_cells": 0, "formula_text_cells": 0, "missing_formula_cache": 0}
    rows = []
    cells_seen = 0
    fallback_row = 0
    for row_node in root.iter(qname(XML_MAIN, "row")):
        fallback_row += 1
        row_number = int(row_node.attrib.get("r", fallback_row))
        if row_number > MAX_ROWS:
            raise ValueError(f"worksheet exceeds the {MAX_ROWS} row limit")
        values: list[str] = []
        fallback_column = 0
        for cell in row_node.findall(qname(XML_MAIN, "c")):
            index = column_index(cell.attrib.get("r", ""), fallback_column)
            fallback_column = index + 1
            if index >= MAX_COLUMNS:
                raise ValueError(f"worksheet exceeds the {MAX_COLUMNS} column limit")
            if len(values) <= index:
                values.extend([""] * (index + 1 - len(values)))
            values[index] = cell_value(cell, strings, formula_mode, counters)
            cells_seen += 1
            if cells_seen > MAX_CELLS:
                raise ValueError(f"worksheet exceeds the {MAX_CELLS} cell limit")
        if any(str(value).strip() for value in values):
            rows.append((row_number, values))
    return rows, counters


def _fmt_xls_num(val: float) -> str:
    if isinstance(val, float) and val.is_integer() and abs(val) < 1e15:
        return str(int(val))
    return str(val)


def _decode_rk(rk: int) -> float:
    if rk & 0x02:
        signed = rk if rk < 0x80000000 else rk - 0x100000000
        val = float(signed >> 2)
    else:
        raw8 = struct.pack("<Q", (rk & 0xFFFFFFFC) << 32)
        val = struct.unpack("<d", raw8)[0]
    return val / 100.0 if (rk & 0x01) else val


def _extract_ole2_workbook_stream(raw: bytes) -> bytes:
    if len(raw) < 512 or raw[:8] != b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        raise ValueError("invalid .xls OLE2 header")
    sec_shift, mini_shift = struct.unpack_from("<HH", raw, 0x1E)
    sec_size = 1 << sec_shift
    mini_size = 1 << mini_shift
    num_fat, first_dir = struct.unpack_from("<II", raw, 0x2C)
    mini_cutoff, first_minifat, num_minifat, first_difat, num_difat = struct.unpack_from("<IIIII", raw, 0x38)

    difat = [s for s in struct.unpack_from("<109I", raw, 0x4C) if s < 0xFFFFFFFC]
    curr_difat = first_difat
    for _ in range(num_difat):
        if curr_difat >= 0xFFFFFFFC:
            break
        off = 512 + curr_difat * sec_size
        entries = struct.unpack_from(f"<{sec_size // 4}I", raw, off)
        difat.extend(s for s in entries[:-1] if s < 0xFFFFFFFC)
        curr_difat = entries[-1]

    fat: list[int] = []
    for sec in difat[:num_fat]:
        off = 512 + sec * sec_size
        fat.extend(struct.unpack_from(f"<{sec_size // 4}I", raw, off))

    def read_chain(start: int, max_bytes: int | None = None) -> bytes:
        chunks = []
        cur = start
        seen = set()
        total = 0
        while cur < 0xFFFFFFFC and cur not in seen and cur < len(fat):
            seen.add(cur)
            off = 512 + cur * sec_size
            chunk = raw[off: off + sec_size]
            chunks.append(chunk)
            total += len(chunk)
            if max_bytes is not None and total >= max_bytes:
                break
            cur = fat[cur]
        data = b"".join(chunks)
        return data[:max_bytes] if max_bytes is not None else data

    dir_bytes = read_chain(first_dir)
    root_start, root_size = 0xFFFFFFFF, 0
    wb_start, wb_size = None, 0
    for pos in range(0, len(dir_bytes), 128):
        entry = dir_bytes[pos: pos + 128]
        if len(entry) < 128:
            break
        name_len, obj_type = struct.unpack_from("<HB", entry, 0x40)
        if obj_type == 0 or name_len < 2:
            continue
        name = entry[: max(0, name_len - 2)].decode("utf-16le", errors="ignore")
        start_sec, size_lo = struct.unpack_from("<II", entry, 0x74)
        if sec_size >= 4096:
            size_lo = struct.unpack_from("<Q", entry, 0x78)[0]
        if obj_type == 5:
            root_start, root_size = start_sec, size_lo
        elif obj_type == 2 and name.lower() in {"workbook", "book"}:
            wb_start, wb_size = start_sec, size_lo
    if wb_start is None:
        raise ValueError("Workbook stream not found in .xls file")
    if wb_size >= mini_cutoff or num_minifat == 0:
        return read_chain(wb_start, wb_size)

    minifat_bytes = read_chain(first_minifat)
    minifat = list(struct.unpack_from(f"<{len(minifat_bytes) // 4}I", minifat_bytes, 0))
    mini_stream = read_chain(root_start, root_size)
    out = []
    cur = wb_start
    seen = set()
    while cur < 0xFFFFFFFC and cur not in seen and cur < len(minifat):
        seen.add(cur)
        off = cur * mini_size
        out.append(mini_stream[off: off + mini_size])
        if sum(len(c) for c in out) >= wb_size:
            break
        cur = minifat[cur]
    return b"".join(out)[:wb_size]


class _BiffReader:
    def __init__(self, chunks: list[bytes]):
        self.chunks = chunks
        self.ci = 0
        self.pos = 0

    def read_bytes(self, n: int) -> bytes:
        out = bytearray()
        while len(out) < n and self.ci < len(self.chunks):
            avail = len(self.chunks[self.ci]) - self.pos
            take = min(n - len(out), avail)
            out.extend(self.chunks[self.ci][self.pos: self.pos + take])
            self.pos += take
            if self.pos >= len(self.chunks[self.ci]):
                self.ci += 1
                self.pos = 0
        return bytes(out)

    def read_unicode(self) -> str:
        hdr = self.read_bytes(3)
        if len(hdr) < 3:
            return ""
        cch, flags = struct.unpack("<HB", hdr)
        rt_b = self.read_bytes(2) if (flags & 0x08) else b""
        rt_runs = struct.unpack("<H", rt_b)[0] if len(rt_b) == 2 else 0
        ext_b = self.read_bytes(4) if (flags & 0x04) else b""
        ext_len = struct.unpack("<I", ext_b)[0] if len(ext_b) == 4 else 0
        chars: list[str] = []
        rem = cch
        is_16 = bool(flags & 0x01)
        while rem > 0 and self.ci < len(self.chunks):
            avail_bytes = len(self.chunks[self.ci]) - self.pos
            if avail_bytes == 0:
                self.ci += 1
                self.pos = 0
                if self.ci < len(self.chunks):
                    cont_flag = self.read_bytes(1)
                    is_16 = bool(cont_flag[0] & 0x01) if cont_flag else is_16
                continue
            step_chars = min(rem, avail_bytes // 2 if is_16 else avail_bytes)
            if step_chars == 0:
                raw_ch = self.read_bytes(2 if is_16 else 1)
                chars.append(raw_ch.decode("utf-16le" if is_16 else "latin1", errors="ignore"))
                rem -= 1
            else:
                raw_ch = self.read_bytes(step_chars * (2 if is_16 else 1))
                chars.append(raw_ch.decode("utf-16le" if is_16 else "latin1", errors="ignore"))
                rem -= step_chars
        if rt_runs:
            self.read_bytes(rt_runs * 4)
        if ext_len:
            self.read_bytes(ext_len)
        return "".join(chars)


def _decode_biff5_bytes(raw_b: bytes) -> str:
    for enc in ("utf-8", "gb18030", "latin1"):
        try:
            return raw_b.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw_b.decode("latin1", errors="ignore")


class _StdlibXlsBook:
    def __init__(self, raw: bytes):
        stream = _extract_ole2_workbook_stream(raw)
        self.stream = stream
        self.is_biff8 = True
        self.sst: list[str] = []
        self.sheet_defs: list[dict] = []
        self._parse_globals()

    def _iter_records(self, start_offset: int = 0):
        pos = start_offset
        n = len(self.stream)
        while pos + 4 <= n:
            rid, rlen = struct.unpack_from("<HH", self.stream, pos)
            pos += 4
            data = self.stream[pos: pos + rlen]
            pos += rlen
            yield rid, data, pos

    def _parse_globals(self):
        records = list(self._iter_records(0))
        idx = 0
        in_globals = False
        while idx < len(records):
            rid, data, _ = records[idx]
            if rid == 0x0809 and len(data) >= 4:
                biff_ver, sub_type = struct.unpack_from("<HH", data, 0)
                if sub_type == 0x0005:
                    in_globals = True
                    self.is_biff8 = biff_ver >= 0x0600
                elif in_globals:
                    break
            elif in_globals and rid == 0x000A:
                break
            elif in_globals and rid == 0x0085 and len(data) >= 7:
                bof_pos, vis, stype = struct.unpack_from("<IBB", data, 0)
                cch = data[6]
                if self.is_biff8 and len(data) >= 8:
                    sflags = data[7]
                    raw_name = data[8: 8 + (cch * 2 if (sflags & 1) else cch)]
                    sname = raw_name.decode("utf-16le" if (sflags & 1) else "latin1", errors="ignore")
                else:
                    sname = _decode_biff5_bytes(data[7: 7 + cch])
                if stype == 0:
                    self.sheet_defs.append({
                        "index": len(self.sheet_defs) + 1,
                        "name": sname,
                        "state": "visible" if vis == 0 else "hidden",
                        "offset": bof_pos,
                    })
            elif in_globals and rid == 0x00FC and len(data) >= 8:
                unique = struct.unpack_from("<I", data, 4)[0]
                chunks = [data[8:]]
                while idx + 1 < len(records) and records[idx + 1][0] == 0x003C:
                    idx += 1
                    chunks.append(records[idx][1])
                reader = _BiffReader(chunks)
                self.sst = [reader.read_unicode() for _ in range(unique)]
            idx += 1

    def parse_sheet(self, one_based_index: int) -> tuple[list[tuple[int, list[str]]], dict]:
        sdef = self.sheet_defs[one_based_index - 1]
        counters = {"formula_cells": 0, "formula_text_cells": 0, "missing_formula_cache": 0}
        grid: dict[int, dict[int, str]] = {}
        max_col_seen = -1
        pending_str_cell: tuple[int, int] | None = None
        started = False
        for rid, data, _ in self._iter_records(sdef["offset"]):
            if rid == 0x0809:
                if started:
                    break
                started = True
                continue
            if not started:
                continue
            if rid == 0x000A:
                break
            if rid == 0x0207 and pending_str_cell is not None:
                r, c = pending_str_cell
                if self.is_biff8:
                    sval = _BiffReader([data]).read_unicode().strip()
                else:
                    cch = struct.unpack_from("<H", data, 0)[0] if len(data) >= 2 else 0
                    sval = _decode_biff5_bytes(data[2: 2 + cch]).strip()
                grid.setdefault(r, {})[c] = sval
                max_col_seen = max(max_col_seen, c)
                pending_str_cell = None
                continue
            pending_str_cell = None
            if rid == 0x0203 and len(data) >= 14:
                r, c, _xf, val = struct.unpack_from("<HHHd", data, 0)
                grid.setdefault(r, {})[c] = _fmt_xls_num(val)
                max_col_seen = max(max_col_seen, c)
            elif rid == 0x027E and len(data) >= 10:
                r, c, _xf, rk = struct.unpack_from("<HHHI", data, 0)
                grid.setdefault(r, {})[c] = _fmt_xls_num(_decode_rk(rk))
                max_col_seen = max(max_col_seen, c)
            elif rid == 0x00BD and len(data) >= 6:
                r, first_c = struct.unpack_from("<HH", data, 0)
                last_c = struct.unpack_from("<H", data, len(data) - 2)[0]
                pos = 4
                for c in range(first_c, last_c + 1):
                    if pos + 6 > len(data) - 2:
                        break
                    _xf, rk = struct.unpack_from("<HI", data, pos)
                    pos += 6
                    grid.setdefault(r, {})[c] = _fmt_xls_num(_decode_rk(rk))
                    max_col_seen = max(max_col_seen, c)
            elif rid == 0x00FD and len(data) >= 10:
                r, c, _xf, sidx = struct.unpack_from("<HHHI", data, 0)
                sval = self.sst[sidx].strip() if 0 <= sidx < len(self.sst) else ""
                grid.setdefault(r, {})[c] = sval
                max_col_seen = max(max_col_seen, c)
            elif rid == 0x0204 and len(data) >= 8:
                r, c, _xf = struct.unpack_from("<HHH", data, 0)
                if self.is_biff8 and len(data) >= 9:
                    sval = _BiffReader([data[6:]]).read_unicode().strip()
                else:
                    cch = struct.unpack_from("<H", data, 6)[0]
                    sval = _decode_biff5_bytes(data[8: 8 + cch]).strip()
                grid.setdefault(r, {})[c] = sval
                max_col_seen = max(max_col_seen, c)
            elif rid == 0x0205 and len(data) >= 8:
                r, c, _xf, bval, is_err = struct.unpack_from("<HHHBB", data, 0)
                grid.setdefault(r, {})[c] = f"#ERR{bval}" if is_err else ("TRUE" if bval else "FALSE")
                max_col_seen = max(max_col_seen, c)
            elif rid == 0x0006 and len(data) >= 14:
                r, c, _xf = struct.unpack_from("<HHH", data, 0)
                counters["formula_cells"] += 1
                res = data[6:14]
                if res[6:8] == b"\xff\xff":
                    kind = res[0]
                    if kind == 0:
                        pending_str_cell = (r, c)
                    elif kind == 1:
                        grid.setdefault(r, {})[c] = "TRUE" if res[2] else "FALSE"
                        max_col_seen = max(max_col_seen, c)
                    elif kind == 2:
                        grid.setdefault(r, {})[c] = f"#ERR{res[2]}"
                        max_col_seen = max(max_col_seen, c)
                else:
                    val = struct.unpack("<d", res)[0]
                    grid.setdefault(r, {})[c] = _fmt_xls_num(val)
                    max_col_seen = max(max_col_seen, c)
        rows: list[tuple[int, list[str]]] = []
        if max_col_seen >= 0:
            for r in sorted(grid.keys()):
                if r >= MAX_ROWS or max_col_seen >= MAX_COLUMNS:
                    raise ValueError("worksheet exceeds row/column limits")
                rmap = grid[r]
                vals = [rmap.get(c, "") for c in range(max_col_seen + 1)]
                if any(v.strip() for v in vals):
                    rows.append((r + 1, vals))
        return rows, counters


def open_xls_book(raw: bytes) -> _StdlibXlsBook:
    return _StdlibXlsBook(raw)


def xls_workbook_sheets(book: _StdlibXlsBook) -> list[dict]:
    return [{"index": s["index"], "name": s["name"], "state": s["state"]} for s in book.sheet_defs]


def parse_xls_sheet(book: _StdlibXlsBook, sheet_info: dict) -> tuple[list[tuple[int, list[str]]], dict]:
    return book.parse_sheet(sheet_info["index"])


def auto_detect_header_row(rows: list[tuple[int, list[str]]]) -> int | None:
    for idx, (number, cells) in enumerate(rows):
        if sum(bool(str(c).strip()) for c in cells) < 2:
            continue
        # Prefer a header row followed within 4 non-empty rows by >= 2 numeric cells
        ahead = rows[idx + 1: idx + 5]
        if any(sum(bool(NUMBER.match(str(c).strip().replace(",", ""))) for c in r_cells) >= 2 for _, r_cells in ahead):
            return number
    return next((number for number, cells in rows if sum(bool(str(cell).strip()) for cell in cells) >= 2), None)


def requested_header_row(value: object) -> int | None:
    if value is None or str(value).strip() == "":
        return None
    try:
        row = int(value)
    except (TypeError, ValueError) as error:
        raise ValueError("header_row must be a one-based integer") from error
    if row < 1 or row > MAX_ROWS:
        raise ValueError(f"header_row must be between 1 and {MAX_ROWS}")
    return row


def table_from_rows(rows: list[tuple[int, list[str]]], header_requested: int | None) -> tuple[list[str], list[list[str]], int, list[dict]]:
    if not rows:
        raise ValueError("selected table contains no non-empty rows")
    if header_requested is None:
        header_index = 0
    else:
        header_index = next((index for index, item in enumerate(rows) if item[0] == header_requested), -1)
        if header_index < 0:
            raise ValueError(f"header_row {header_requested} is empty or absent")
    physical_header_row, raw_headers = rows[header_index]
    data_rows = [list(values) for _number, values in rows[header_index + 1:]]
    width = max([len(raw_headers), *(len(row) for row in data_rows)] or [0])
    last_nonempty = -1
    for row in [raw_headers, *data_rows]:
        for index, value in enumerate(row):
            if str(value).strip():
                last_nonempty = max(last_nonempty, index)
    width = last_nonempty + 1
    if width < 1:
        raise ValueError("header row has no usable columns")
    if width > MAX_COLUMNS or len(data_rows) > MAX_ROWS:
        raise ValueError("selected table exceeds normalization limits")
    raw_headers = list(raw_headers) + [""] * (width - len(raw_headers))
    used: dict[str, int] = {}
    headers = []
    mapping = []
    for index, original in enumerate(raw_headers[:width], 1):
        base = str(original).strip() or f"column_{index}"
        count = used.get(base, 0) + 1
        used[base] = count
        normalized = base if count == 1 else f"{base}_{count}"
        while normalized in headers:
            count += 1
            used[base] = count
            normalized = f"{base}_{count}"
        headers.append(normalized)
        if normalized != str(original):
            mapping.append({"column": index, "original": str(original), "normalized": normalized})
    normalized_rows = []
    for row in data_rows:
        padded = (list(row) + [""] * width)[:width]
        if any(str(value).strip() for value in padded):
            normalized_rows.append([str(value) for value in padded])
    if len(headers) * max(1, len(normalized_rows)) > MAX_CELLS:
        raise ValueError(f"selected table exceeds the {MAX_CELLS} cell limit")
    return headers, normalized_rows, physical_header_row, mapping


def protect_csv_cell(value: str) -> tuple[str, bool]:
    text = str(value)
    stripped = text.lstrip()
    if not stripped:
        return text, False
    risky = stripped[0] in {"=", "+", "@"} or (stripped[0] == "-" and not NUMBER.match(stripped)) or text[0] in {"\t", "\r"}
    if risky and not text.startswith("'"):
        return "'" + text, True
    return text, False


def protect_table(headers: list[str], rows: list[list[str]]) -> tuple[list[str], list[list[str]], int]:
    count = 0
    safe_headers = []
    for value in headers:
        safe, changed = protect_csv_cell(value)
        safe_headers.append(safe)
        count += int(changed)
    safe_rows = []
    for row in rows:
        safe_row = []
        for value in row:
            safe, changed = protect_csv_cell(value)
            safe_row.append(safe)
            count += int(changed)
        safe_rows.append(safe_row)
    return safe_headers, safe_rows, count


def inspect_manifest(root: Path, source: Path, raw: bytes, payload: dict) -> dict:
    base = {
        "skill": "sch-data-normalize",
        "mode": "inspect",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "source": {"path": relative(root, source), "sha256": sha256_bytes(raw), "bytes": len(raw), "format": source.suffix.lower().lstrip(".")},
        "writes": [],
    }
    if source.suffix.lower() in {".xlsx", ".xls"}:
        is_xls = source.suffix.lower() == ".xls"
        if is_xls:
            book = open_xls_book(raw)
            sheets = xls_workbook_sheets(book)
            base["workbook"] = {"sheets": [{key: sheet[key] for key in ("index", "name", "state")} for sheet in sheets]}
            if payload.get("plot_table") is True:
                visible = [sheet for sheet in sheets if sheet["state"] == "visible"]
                if not visible:
                    raise ValueError("workbook has no visible worksheets")
                requested = payload.get("sheet_index")
                sheet = select_sheet(visible, requested if requested is not None else visible[0]["index"])
                rows, counters = parse_xls_sheet(book, sheet)
                header = requested_header_row(payload.get("header_row"))
                if header is None:
                    header = auto_detect_header_row(rows)
                if not rows and header is None:
                    headers, values, physical_row = [], [], 1
                else:
                    headers, values, physical_row, _mapping = table_from_rows(rows, header)
                base["selection"] = {"sheet": sheet["name"], "sheet_index": sheet["index"], "header_row": physical_row, "formula_mode": "cached", **counters}
                base["table"] = {"headers": headers, "rows": values}
        else:
            with safe_xlsx_archive(io.BytesIO(raw)) as archive:
                sheets = workbook_sheets(archive)
                base["workbook"] = {"sheets": [{key: sheet[key] for key in ("index", "name", "state")} for sheet in sheets]}
                if payload.get("plot_table") is True:
                    visible = [sheet for sheet in sheets if sheet["state"] == "visible"]
                    if not visible:
                        raise ValueError("workbook has no visible worksheets")
                    requested = payload.get("sheet_index")
                    sheet = select_sheet(visible, requested if requested is not None else visible[0]["index"])
                    rows, counters = parse_xlsx_sheet(archive, sheet, "cached")
                    header = requested_header_row(payload.get("header_row"))
                    if header is None:
                        header = auto_detect_header_row(rows)
                    if not rows and header is None:
                        headers, values, physical_row = [], [], 1
                    else:
                        headers, values, physical_row, _mapping = table_from_rows(rows, header)
                    base["selection"] = {"sheet": sheet["name"], "sheet_index": sheet["index"], "header_row": physical_row, "formula_mode": "cached", **counters}
                    base["table"] = {"headers": headers, "rows": values}
                    if len(json.dumps(base, ensure_ascii=False).encode("utf-8")) > 6 * 1024 * 1024:
                        raise ValueError("worksheet is too large for the plotting workbench (6 MiB table limit)")
        return base
    text, encoding = decode_text(raw)
    delimiter = detect_delimiter(text, source.suffix.lower(), payload.get("delimiter"))
    parsed = parse_delimited(text, delimiter)
    base["text"] = {
        "encoding": encoding,
        "delimiter": delimiter,
        "non_empty_rows": len(parsed),
        "preview": [{"row": row_number, "values": values[:20]} for row_number, values in parsed[:10]],
    }
    return base


def write_csv(path: Path, headers: list[str], rows: list[list[str]]) -> None:
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(headers)
        writer.writerows(rows)


def report_text(manifest: dict) -> str:
    source = manifest["source"]
    selection = manifest["selection"]
    table = manifest["table"]
    notes = [
        "# Normalized material data",
        "",
        f"- Source: `{source['path']}`",
        f"- Source SHA-256: `{source['sha256']}`",
        f"- Source format: `{source['format']}`",
        f"- Header row: `{selection['header_row']}`",
        f"- Rows: `{table['rows']}`",
        f"- Columns: `{table['columns']}`",
    ]
    if selection.get("sheet"):
        notes.append(f"- Sheet: `{selection['sheet']}` (index {selection['sheet_index']})")
        notes.append(f"- Formula mode: `{selection['formula_mode']}`")
    else:
        notes.append(f"- Source encoding: `{source.get('encoding', '')}`")
        notes.append(f"- Detected delimiter: `{selection.get('delimiter', '')}`")
    notes.extend([
        f"- Renamed empty/duplicate headers: `{len(table['header_mapping'])}`",
        f"- Escaped formula-like CSV cells: `{table['csv_injection_escaped_cells']}`",
        "",
        "> Structural conversion only. The source file was not changed, and no values were cleaned, filtered, smoothed, imputed, aggregated, or formula-evaluated.",
        "",
        f"Next plot input: `{manifest['ready_for']['data_path']}`",
        "",
    ])
    return "\n".join(notes)


def normalize(root: Path, source: Path, raw: bytes, payload: dict) -> dict:
    output_root_name, normalized_root = safe_output_root(root, payload.get("output_root"))
    header_requested = requested_header_row(payload.get("header_row"))
    formula_mode = str(payload.get("formula_mode") or "cached").strip().lower()
    if formula_mode not in {"cached", "formula_text", "reject"}:
        raise ValueError("formula_mode must be cached, formula_text, or reject")
    source_metadata = {
        "path": relative(root, source), "sha256": sha256_bytes(raw), "bytes": len(raw), "format": source.suffix.lower().lstrip("."),
    }
    counters = {"formula_cells": 0, "formula_text_cells": 0, "missing_formula_cache": 0}
    selection: dict = {"header_row_requested": header_requested}
    if source.suffix.lower() in {".xlsx", ".xls"}:
        if source.suffix.lower() == ".xls":
            if formula_mode == "formula_text":
                raise ValueError("legacy .xls supports cached formula values only; save as .xlsx to export formula text")
            book = open_xls_book(raw)
            sheets = xls_workbook_sheets(book)
            sheet = select_sheet(sheets, payload.get("sheet"))
            rows, counters = parse_xls_sheet(book, sheet)
            if formula_mode == "reject" and counters["formula_cells"]:
                raise ValueError("worksheet contains formulas and formula_mode is reject")
        else:
            with safe_xlsx_archive(io.BytesIO(raw)) as archive:
                sheets = workbook_sheets(archive)
                sheet = select_sheet(sheets, payload.get("sheet"))
                rows, counters = parse_xlsx_sheet(archive, sheet, formula_mode)
        if counters["missing_formula_cache"] and not bool(payload.get("allow_missing_formula_cache", False)):
            raise ValueError(
                f"{counters['missing_formula_cache']} formula cells have no cached value; recalculate and save the workbook, choose formula_text, or explicitly allow missing caches"
            )
        selection.update({
            "sheet": sheet["name"], "sheet_index": sheet["index"], "sheet_state": sheet["state"],
            "formula_mode": formula_mode,
            "allow_missing_formula_cache": bool(payload.get("allow_missing_formula_cache", False)),
        })
    else:
        text, encoding = decode_text(raw)
        delimiter = detect_delimiter(text, source.suffix.lower(), payload.get("delimiter"))
        rows = parse_delimited(text, delimiter)
        source_metadata["encoding"] = encoding
        selection["delimiter"] = delimiter
    effective_header = header_requested if header_requested is not None else auto_detect_header_row(rows)
    headers, data_rows, physical_header_row, mapping = table_from_rows(rows, effective_header)
    selection["header_row"] = physical_header_row
    headers, data_rows, escaped = protect_table(headers, data_rows)
    request = {
        "source_sha256": source_metadata["sha256"],
        "source_path": source_metadata["path"],
        "output_root": output_root_name,
        "selection": selection,
    }
    request_sha = sha256_bytes(json.dumps(request, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8"))
    stem = re.sub(r"[^A-Za-z0-9._-]+", "-", source.stem).strip("-.") or "dataset"
    directory_name = f"{stem}-{source_metadata['sha256'][:12]}-{request_sha[:8]}"
    output = (normalized_root / directory_name).resolve()
    if not inside(normalized_root, output):
        raise ValueError("normalized output escaped the configured output root")
    csv_path = output / "normalized.csv"
    manifest_path = output / "normalize-manifest.json"
    report_path = output / "normalize-report.md"
    output_paths = [relative(root, csv_path), relative(root, report_path), relative(root, manifest_path)]
    if output.exists():
        if not manifest_path.is_file():
            raise ValueError("immutable normalized output exists without a valid manifest")
        existing = json.loads(manifest_path.read_text(encoding="utf-8"))
        if existing.get("request", {}).get("sha256") != request_sha or existing.get("source", {}).get("sha256") != source_metadata["sha256"]:
            raise ValueError("immutable normalized output identity collision")
        existing["result_status"] = "existing"
        return existing
    manifest = {
        "skill": "sch-data-normalize",
        "mode": "normalize",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "source": source_metadata,
        "request": {**request, "sha256": request_sha},
        "selection": selection,
        "table": {
            "rows": len(data_rows), "columns": len(headers), "headers": headers,
            "header_mapping": mapping,
            "formula_cells": counters["formula_cells"],
            "formula_text_cells": counters["formula_text_cells"],
            "missing_formula_cache": counters["missing_formula_cache"],
            "csv_injection_escaped_cells": escaped,
        },
        "output": {"encoding": "UTF-8-BOM", "delimiter": ",", "line_ending": "LF"},
        "ready_for": {"skill": "sch-data-plot", "data_path": output_paths[0]},
        "outputs": output_paths,
        "writes": output_paths,
        "result_status": "created",
    }
    normalized_root.mkdir(parents=True, exist_ok=True)
    temp = normalized_root / f".{directory_name}.tmp-{os.getpid()}"
    if temp.exists():
        raise ValueError("temporary normalized output already exists")
    try:
        temp.mkdir()
        write_csv(temp / csv_path.name, headers, data_rows)
        (temp / report_path.name).write_text(report_text(manifest), encoding="utf-8")
        (temp / manifest_path.name).write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(temp, output)
    except Exception:
        if temp.exists() and inside(normalized_root, temp):
            shutil.rmtree(temp)
        raise
    return manifest


def export_sheets_txt(root: Path, source: Path, raw: bytes) -> dict:
    if source.suffix.lower() not in {".xlsx", ".xls"}:
        raise ValueError("export_sheets_txt is only supported for .xls and .xlsx workbooks")
    parent = source.parent.resolve()
    if not inside(root, parent):
        raise ValueError("workbook parent directory must remain inside the workspace")
    exports = []
    writes = []
    if source.suffix.lower() == ".xls":
        book = open_xls_book(raw)
        sheets = [s for s in xls_workbook_sheets(book) if s["state"] == "visible"]
        sheet_loader = lambda s: parse_xls_sheet(book, s)
    else:
        archive = safe_xlsx_archive(io.BytesIO(raw))
        sheets = [s for s in workbook_sheets(archive) if s["state"] == "visible"]
        sheet_loader = lambda s: parse_xlsx_sheet(archive, s, "cached")
    skipped = []
    try:
        for s in sheets:
            rows, _counters = sheet_loader(s)
            if not rows:
                skipped.append(s["name"])
                continue
            hdr = auto_detect_header_row(rows)
            headers, data_rows, physical_row, _map = table_from_rows(rows, hdr)
            safe_sheet = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", s["name"].strip()).strip(". ") or f"Sheet{s['index']}"
            table = io.StringIO(newline="")
            writer = csv.writer(table, delimiter="\t", lineterminator="\n")
            writer.writerow(headers)
            writer.writerows(data_rows)
            content = table.getvalue().encode("utf-8")
            stem = f"{source.stem}_{safe_sheet}"
            digest = sha256_bytes(content)[:10]
            for name in [f"{stem}.txt", f"{stem}_{s['index']}_{digest}.txt"]:
                target = parent / name
                if not inside(parent, target.resolve()) or target.is_symlink():
                    raise ValueError("exported sheet filename escaped parent directory or is a symbolic link")
                try:
                    with target.open("xb") as handle:
                        handle.write(content)
                    writes.append(relative(root, target))
                    break
                except FileExistsError:
                    if target.is_file() and target.stat().st_size == len(content) and target.read_bytes() == content:
                        break
            else:
                raise ValueError(f"existing TXT files conflict with worksheet {s['name']}")
            rel_path = relative(root, target)
            exports.append({"sheet": s["name"], "sheet_index": s["index"], "header_row": physical_row, "rows": len(data_rows), "columns": len(headers), "path": rel_path, "missing_formula_cache": _counters["missing_formula_cache"]})
    finally:
        if source.suffix.lower() == ".xlsx":
            archive.close()
    if not exports:
        raise ValueError("workbook contains no non-empty visible worksheets to export")
    return {
        "skill": "sch-data-normalize",
        "mode": "export_sheets_txt",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "source": {"path": relative(root, source), "sha256": sha256_bytes(raw), "bytes": len(raw)},
        "exports": exports,
        "skipped_empty_sheets": skipped,
        "outputs": [item["path"] for item in exports],
        "writes": writes,
    }


def main() -> int:
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd().resolve()
    payload = load_input(sys.argv[2] if len(sys.argv) > 2 else "")
    source = safe_source(root, payload.get("data_path") or payload.get("path"))
    raw = source.read_bytes()
    mode = str(payload.get("mode") or "normalize").strip().lower()
    if mode == "inspect":
        result = inspect_manifest(root, source, raw, payload)
    elif mode == "normalize":
        result = normalize(root, source, raw, payload)
    elif mode == "export_sheets_txt":
        result = export_sheets_txt(root, source, raw)
    else:
        raise ValueError("mode must be inspect, normalize, or export_sheets_txt")
    print(json.dumps(result, ensure_ascii=False, indent=None if payload.get("plot_table") is True else 2))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, ET.ParseError, zipfile.BadZipFile, json.JSONDecodeError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(2)
