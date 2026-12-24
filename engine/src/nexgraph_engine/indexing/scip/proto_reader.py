"""Streaming reader tối thiểu cho định dạng nhị phân SCIP (`index.scip`), không nạp toàn bộ tệp vào RAM.

Số trường protobuf đối chiếu trực tiếp từ định nghĩa wire format chính thức tại
`scip-code/scip` (trước đây là `sourcegraph/scip`), tệp `scip.proto` ở nhánh `main`:
`Index` (metadata=1, documents=2, external_symbols=3), `Metadata` (version=1, tool_info=2,
project_root=3, text_document_encoding=4), `ToolInfo` (name=1, version=2, arguments=3),
`Document` (relative_path=1, occurrences=2, symbols=3, language=4, text=5, position_encoding=6),
`Occurrence` (range=1 packed int32 đã deprecated, symbol=2, symbol_roles=3, syntax_kind=5,
enclosing_range=7, single_line_range=8, multi_line_range=9, single_line_enclosing_range=10,
multi_line_enclosing_range=11), `SymbolInformation` (symbol=1, documentation=3,
relationships=4, kind=5, signature_documentation=7, enclosing_symbol=8), `Relationship`
(symbol=1, is_reference=2, is_implementation=3, is_type_definition=4, is_definition=5),
`SingleLineRange` (line=1, start_character=2, end_character=3), `MultiLineRange`
(start_line=1, start_character=2, end_line=3, end_character=4) và enum `SymbolRole`
(Definition=0x1, Import=0x2, WriteAccess=0x4, ReadAccess=0x8, Generated=0x10,
Test=0x20, ForwardDefinition=0x40). Tài liệu này chỉ dùng các số trường/wire type
công khai đó; không chép mã nguồn của dự án tham chiếu.
"""
from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

MAX_DOCUMENT_BYTES = 64 * 1024 * 1024
DEFINITION_ROLE = 0x1
IMPORT_ROLE = 0x2
WRITE_ACCESS_ROLE = 0x4
READ_ACCESS_ROLE = 0x8
GENERATED_ROLE = 0x10
TEST_ROLE = 0x20
FORWARD_DEFINITION_ROLE = 0x40

ROLE_BITS: tuple[tuple[int, str], ...] = (
    (DEFINITION_ROLE, "Definition"),
    (IMPORT_ROLE, "Import"),
    (WRITE_ACCESS_ROLE, "WriteAccess"),
    (READ_ACCESS_ROLE, "ReadAccess"),
    (GENERATED_ROLE, "Generated"),
    (TEST_ROLE, "Test"),
    (FORWARD_DEFINITION_ROLE, "ForwardDefinition"),
)

POSITION_ENCODING_UNSPECIFIED = 0
POSITION_ENCODING_UTF8 = 1
POSITION_ENCODING_UTF16 = 2
POSITION_ENCODING_UTF32 = 3

POSITION_ENCODING_NAMES: dict[int, str] = {
    POSITION_ENCODING_UNSPECIFIED: "UnspecifiedPositionEncoding",
    POSITION_ENCODING_UTF8: "UTF8CodeUnitOffsetFromLineStart",
    POSITION_ENCODING_UTF16: "UTF16CodeUnitOffsetFromLineStart",
    POSITION_ENCODING_UTF32: "UTF32CodeUnitOffsetFromLineStart",
}

SYNTAX_KIND_IDENTIFIER_FUNCTION = 15
SYNTAX_KIND_IDENTIFIER_FUNCTION_DEF = 16
SYNTAX_KIND_IDENTIFIER_MACRO = 17
SYNTAX_KIND_IDENTIFIER_MACRO_DEF = 18

_WIRE_VARINT = 0
_WIRE_FIXED64 = 1
_WIRE_LENGTH = 2
_WIRE_FIXED32 = 5


def decode_role_names(roles: int) -> tuple[str, ...]:
    """Giải mã bitset `SymbolRole` thành danh sách tên vai trò theo thứ tự chuẩn scip.proto."""
    return tuple(name for bit, name in ROLE_BITS if roles & bit)


@dataclass(frozen=True)
class ScipToolInfo:
    name: str = ""
    version: str = ""
    arguments: tuple[str, ...] = ()


@dataclass(frozen=True)
class ScipMetadata:
    version: int = 0
    tool_info: ScipToolInfo | None = None
    project_root: str = ""
    text_document_encoding: int = 0


@dataclass(frozen=True)
class ScipRelationship:
    symbol: str
    is_reference: bool = False
    is_implementation: bool = False
    is_type_definition: bool = False
    is_definition: bool = False


@dataclass(frozen=True)
class Occurrence:
    """Một lần xuất hiện của ký hiệu trong tài liệu (field `Occurrence` của scip.proto)."""

    symbol: str
    range: tuple[int, ...]
    roles: int = 0
    syntax_kind: int = 0
    enclosing_range: tuple[int, ...] = ()

    @property
    def symbol_roles(self) -> int:
        return self.roles

    @property
    def is_definition(self) -> bool:
        return bool(self.roles & DEFINITION_ROLE)

    @property
    def is_import(self) -> bool:
        return bool(self.roles & IMPORT_ROLE)

    @property
    def is_write_access(self) -> bool:
        return bool(self.roles & WRITE_ACCESS_ROLE)

    @property
    def is_read_access(self) -> bool:
        return bool(self.roles & READ_ACCESS_ROLE)

    @property
    def is_generated(self) -> bool:
        return bool(self.roles & GENERATED_ROLE)

    @property
    def is_test(self) -> bool:
        return bool(self.roles & TEST_ROLE)

    @property
    def is_forward_definition(self) -> bool:
        return bool(self.roles & FORWARD_DEFINITION_ROLE)

    @property
    def role_names(self) -> tuple[str, ...]:
        return decode_role_names(self.roles)


@dataclass(frozen=True)
class ScipSymbol:
    """SymbolInformation của một Document: chuỗi ký hiệu SCIP đã tách scheme/package/descriptor."""

    raw: str
    scheme: str
    package: str
    descriptor_parts: tuple[str, ...]
    documentation: tuple[str, ...] = ()
    relationships: tuple[ScipRelationship, ...] = ()
    kind: int = 0
    signature_text: str | None = None
    enclosing_symbol: str = ""

    @property
    def symbol(self) -> str:
        return self.raw

    @property
    def package_parts(self) -> tuple[str, ...]:
        return tuple(self.package.split(" ")) if self.package else ()

    @property
    def path(self) -> str:
        return "".join(self.descriptor_parts)


@dataclass(frozen=True)
class Document:
    relative_path: str
    language: str
    occurrences: tuple[Occurrence, ...]
    symbols: tuple[ScipSymbol, ...]
    position_encoding: int = POSITION_ENCODING_UNSPECIFIED
    text: str | None = None

    @property
    def position_encoding_name(self) -> str:
        return POSITION_ENCODING_NAMES.get(self.position_encoding, "UnspecifiedPositionEncoding")


# Tên khác cho tương thích với người gọi quen gọi "symbol info" của SCIP.
ScipDocument = Document
ScipOccurrence = Occurrence
SymbolInfo = ScipSymbol


def _to_int32(value: int) -> int:
    value &= 0xFFFF_FFFF
    return value - (1 << 32) if value >= (1 << 31) else value


def _read_varint_at(data: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        if pos >= len(data):
            raise ValueError("varint bị cắt cụt trong index SCIP")
        byte = data[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, pos
        shift += 7
        if shift >= 70:
            raise ValueError("varint hỏng/quá dài trong index SCIP")


def _iter_fields(data: bytes) -> Iterator[tuple[int, int, int | bytes]]:
    """Liệt kê các trường protobuf trong một message đã nằm gọn trong RAM (≤ một Document)."""
    pos = 0
    while pos < len(data):
        tag, pos = _read_varint_at(data, pos)
        field, wire = tag >> 3, tag & 0x7
        if field == 0:
            raise ValueError("số trường protobuf bằng 0 trong index SCIP")
        if wire == _WIRE_VARINT:
            value, pos = _read_varint_at(data, pos)
            yield field, wire, value
        elif wire == _WIRE_LENGTH:
            length, pos = _read_varint_at(data, pos)
            if pos + length > len(data):
                raise ValueError("trường length-delimited vượt quá dữ liệu SCIP")
            yield field, wire, data[pos:pos + length]
            pos += length
        elif wire == _WIRE_FIXED64:
            if pos + 8 > len(data):
                raise ValueError("trường fixed64 bị cắt cụt trong index SCIP")
            yield field, wire, data[pos:pos + 8]
            pos += 8
        elif wire == _WIRE_FIXED32:
            if pos + 4 > len(data):
                raise ValueError("trường fixed32 bị cắt cụt trong index SCIP")
            yield field, wire, data[pos:pos + 4]
            pos += 4
        else:
            raise ValueError(f"wire type không hỗ trợ trong index SCIP: {wire}")


def _decode_str(value: int | bytes) -> str:
    if not isinstance(value, bytes):
        raise ValueError("trường chuỗi SCIP không đúng wire type length-delimited")
    try:
        return value.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("chuỗi UTF-8 hỏng trong index SCIP") from exc


def _unpack_int32(data: bytes) -> list[int]:
    out: list[int] = []
    pos = 0
    while pos < len(data):
        value, pos = _read_varint_at(data, pos)
        out.append(_to_int32(value))
    return out


def _parse_typed_range(data: bytes, *, multi: bool) -> tuple[int, ...]:
    values = [0, 0, 0, 0][:4 if multi else 3]
    for field, wire, value in _iter_fields(data):
        if wire == _WIRE_VARINT and isinstance(value, int) and 1 <= field <= len(values):
            values[field - 1] = _to_int32(value)
    return tuple(values)


def _parse_occurrence(data: bytes) -> Occurrence:
    symbol = ""
    roles = 0
    syntax_kind = 0
    packed: list[int] = []
    typed: tuple[int, ...] | None = None
    enclosing_packed: list[int] = []
    enclosing_typed: tuple[int, ...] | None = None
    for field, wire, value in _iter_fields(data):
        if field == 1:
            if wire == _WIRE_LENGTH and isinstance(value, bytes):
                packed.extend(_unpack_int32(value))
            elif wire == _WIRE_VARINT and isinstance(value, int):
                packed.append(_to_int32(value))
        elif field == 2 and wire == _WIRE_LENGTH:
            symbol = _decode_str(value)
        elif field == 3 and wire == _WIRE_VARINT and isinstance(value, int):
            roles = _to_int32(value)
        elif field == 5 and wire == _WIRE_VARINT and isinstance(value, int):
            syntax_kind = _to_int32(value)
        elif field == 7:
            if wire == _WIRE_LENGTH and isinstance(value, bytes):
                enclosing_packed.extend(_unpack_int32(value))
            elif wire == _WIRE_VARINT and isinstance(value, int):
                enclosing_packed.append(_to_int32(value))
        elif field == 8 and wire == _WIRE_LENGTH and isinstance(value, bytes):
            typed = _parse_typed_range(value, multi=False)
        elif field == 9 and wire == _WIRE_LENGTH and isinstance(value, bytes):
            typed = _parse_typed_range(value, multi=True)
        elif field == 10 and wire == _WIRE_LENGTH and isinstance(value, bytes):
            enclosing_typed = _parse_typed_range(value, multi=False)
        elif field == 11 and wire == _WIRE_LENGTH and isinstance(value, bytes):
            enclosing_typed = _parse_typed_range(value, multi=True)
    # Theo scip.proto mới, typed_range thắng range packed khi cả hai cùng có mặt.
    return Occurrence(
        symbol=symbol,
        range=typed if typed is not None else tuple(packed),
        roles=roles,
        syntax_kind=syntax_kind,
        enclosing_range=enclosing_typed if enclosing_typed is not None else tuple(enclosing_packed),
    )


def _split_symbol(raw: str) -> list[str]:
    """Tách chuỗi ký hiệu SCIP: một dấu cách là phân cách, hai dấu cách là dấu cách trong tên."""
    tokens: list[str] = []
    current: list[str] = []
    i = 0
    while i < len(raw):
        if raw[i] == " ":
            if i + 1 < len(raw) and raw[i + 1] == " ":
                current.append(" ")
                i += 2
                continue
            tokens.append("".join(current))
            current = []
            i += 1
            continue
        current.append(raw[i])
        i += 1
    tokens.append("".join(current))
    return tokens


def parse_symbol(raw: str) -> ScipSymbol:
    if not raw:
        return ScipSymbol(raw="", scheme="", package="", descriptor_parts=())
    tokens = _split_symbol(raw)
    if raw.startswith("local ") and len(tokens) >= 2:
        return ScipSymbol(raw=raw, scheme="local", package="", descriptor_parts=tuple(tokens[1:]))
    scheme = tokens[0]
    if len(tokens) >= 4:
        return ScipSymbol(raw=raw, scheme=scheme, package=" ".join(tokens[1:4]),
                          descriptor_parts=tuple(tokens[4:]))
    return ScipSymbol(raw=raw, scheme=scheme, package="", descriptor_parts=tuple(tokens[1:]))


def _parse_relationship(data: bytes) -> ScipRelationship | None:
    symbol = ""
    is_ref = False
    is_impl = False
    is_type_def = False
    is_def = False
    for field, wire, value in _iter_fields(data):
        if field == 1 and wire == _WIRE_LENGTH:
            symbol = _decode_str(value)
        elif field == 2 and wire == _WIRE_VARINT and isinstance(value, int):
            is_ref = bool(value)
        elif field == 3 and wire == _WIRE_VARINT and isinstance(value, int):
            is_impl = bool(value)
        elif field == 4 and wire == _WIRE_VARINT and isinstance(value, int):
            is_type_def = bool(value)
        elif field == 5 and wire == _WIRE_VARINT and isinstance(value, int):
            is_def = bool(value)
    if not symbol:
        return None
    return ScipRelationship(
        symbol=symbol,
        is_reference=is_ref,
        is_implementation=is_impl,
        is_type_definition=is_type_def,
        is_definition=is_def,
    )


def _parse_signature_text(data: bytes) -> str | None:
    # Signature dùng lại field Document: field 5 = text
    for field, wire, value in _iter_fields(data):
        if field == 5 and wire == _WIRE_LENGTH:
            text = _decode_str(value).strip()
            return text or None
    return None


def _parse_symbol_information(data: bytes) -> ScipSymbol:
    raw = ""
    docs: list[str] = []
    rels: list[ScipRelationship] = []
    kind = 0
    signature_text: str | None = None
    enclosing_symbol = ""
    for field, wire, value in _iter_fields(data):
        if field == 1 and wire == _WIRE_LENGTH:
            raw = _decode_str(value)
        elif field == 3 and wire == _WIRE_LENGTH:
            docs.append(_decode_str(value))
        elif field == 4 and wire == _WIRE_LENGTH and isinstance(value, bytes):
            rel = _parse_relationship(value)
            if rel is not None:
                rels.append(rel)
        elif field == 5 and wire == _WIRE_VARINT and isinstance(value, int):
            kind = _to_int32(value)
        elif field == 7 and wire == _WIRE_LENGTH and isinstance(value, bytes):
            signature_text = _parse_signature_text(value)
        elif field == 8 and wire == _WIRE_LENGTH:
            enclosing_symbol = _decode_str(value)
    parsed = parse_symbol(raw)
    if not parsed.raw:
        return parsed
    return ScipSymbol(
        raw=parsed.raw,
        scheme=parsed.scheme,
        package=parsed.package,
        descriptor_parts=parsed.descriptor_parts,
        documentation=tuple(docs),
        relationships=tuple(rels),
        kind=kind,
        signature_text=signature_text,
        enclosing_symbol=enclosing_symbol,
    )


def _parse_tool_info(data: bytes) -> ScipToolInfo:
    name = ""
    version = ""
    args: list[str] = []
    for field, wire, value in _iter_fields(data):
        if wire != _WIRE_LENGTH:
            continue
        if field == 1:
            name = _decode_str(value)
        elif field == 2:
            version = _decode_str(value)
        elif field == 3:
            args.append(_decode_str(value))
    return ScipToolInfo(name=name, version=version, arguments=tuple(args))


def _parse_metadata(data: bytes) -> ScipMetadata:
    version = 0
    tool_info: ScipToolInfo | None = None
    project_root = ""
    encoding = 0
    for field, wire, value in _iter_fields(data):
        if field == 1 and wire == _WIRE_VARINT and isinstance(value, int):
            version = _to_int32(value)
        elif field == 2 and wire == _WIRE_LENGTH and isinstance(value, bytes):
            tool_info = _parse_tool_info(value)
        elif field == 3 and wire == _WIRE_LENGTH:
            project_root = _decode_str(value)
        elif field == 4 and wire == _WIRE_VARINT and isinstance(value, int):
            encoding = _to_int32(value)
    return ScipMetadata(
        version=version,
        tool_info=tool_info,
        project_root=project_root,
        text_document_encoding=encoding,
    )


def _parse_document(data: bytes) -> Document:
    relative_path = ""
    language = ""
    occurrences: list[Occurrence] = []
    symbols: list[ScipSymbol] = []
    text: str | None = None
    position_encoding = POSITION_ENCODING_UNSPECIFIED
    for field, wire, value in _iter_fields(data):
        if field == 6 and wire == _WIRE_VARINT and isinstance(value, int):
            position_encoding = _to_int32(value)
            continue
        if wire != _WIRE_LENGTH or not isinstance(value, bytes):
            continue
        if field == 1:
            relative_path = _decode_str(value)
        elif field == 4:
            language = _decode_str(value)
        elif field == 5:
            text = _decode_str(value)
        elif field == 2:
            occurrences.append(_parse_occurrence(value))
        elif field == 3:
            symbol = _parse_symbol_information(value)
            if symbol.raw:
                symbols.append(symbol)
    return Document(
        relative_path=relative_path,
        language=language,
        occurrences=tuple(occurrences),
        symbols=tuple(symbols),
        position_encoding=position_encoding,
        text=text,
    )


class _Stream:
    """Đọc tuần tự từ tệp theo khối nhỏ; chỉ giữ một Document vào RAM (tối đa 64 MiB)."""

    def __init__(self, raw: BinaryIO, chunk_size: int = 65_536) -> None:
        self._raw = raw
        self._chunk_size = chunk_size
        self._buf = b""
        self._pos = 0
        self._eof = False

    def _fill(self) -> bool:
        if self._pos < len(self._buf):
            return True
        if self._eof:
            return False
        chunk = self._raw.read(self._chunk_size)
        if not chunk:
            self._eof = True
            return False
        self._buf = chunk
        self._pos = 0
        return True

    def read_byte(self) -> int | None:
        if not self._fill():
            return None
        byte = self._buf[self._pos]
        self._pos += 1
        return byte

    def read_varint(self) -> int | None:
        """Đọc varint; `None` chỉ khi hết tệp sạch ngay trước varint đầu tiên."""
        first = self.read_byte()
        if first is None:
            return None
        result = first & 0x7F
        if not first & 0x80:
            return result
        shift = 7
        while True:
            byte = self.read_byte()
            if byte is None:
                raise ValueError("varint bị cắt cụt trong index SCIP")
            result |= (byte & 0x7F) << shift
            if not byte & 0x80:
                return result
            shift += 7
            if shift >= 70:
                raise ValueError("varint hỏng/quá dài trong index SCIP")

    def read_required_varint(self) -> int:
        value = self.read_varint()
        if value is None:
            raise ValueError("index SCIP bị cắt cụt giữa chừng")
        return value

    def read_exact(self, size: int) -> bytes:
        out = bytearray()
        while len(out) < size:
            if not self._fill():
                raise ValueError("index SCIP bị cắt cụt giữa chừng")
            take = min(size - len(out), len(self._buf) - self._pos)
            out += self._buf[self._pos:self._pos + take]
            self._pos += take
        return bytes(out)

    def skip(self, size: int) -> None:
        remaining = size
        while remaining > 0:
            if not self._fill():
                raise ValueError("index SCIP bị cắt cụt giữa chừng")
            take = min(remaining, len(self._buf) - self._pos)
            self._pos += take
            remaining -= take


def read_index_metadata(path: str | Path) -> ScipMetadata:
    """Đọc `Metadata` (trường 1) từ tệp SCIP nhị phân theo luồng."""
    with Path(path).open("rb") as raw:
        stream = _Stream(raw)
        while True:
            tag = stream.read_varint()
            if tag is None:
                return ScipMetadata()
            field, wire = tag >> 3, tag & 0x7
            if field == 0:
                raise ValueError("số trường protobuf bằng 0 trong index SCIP")
            if wire == _WIRE_VARINT:
                stream.read_required_varint()
            elif wire == _WIRE_LENGTH:
                length = stream.read_required_varint()
                if field == 1:
                    if length > MAX_DOCUMENT_BYTES:
                        raise ValueError("Metadata SCIP vượt quá giới hạn kích thước")
                    return _parse_metadata(stream.read_exact(length))
                stream.skip(length)
            elif wire == _WIRE_FIXED64:
                stream.skip(8)
            elif wire == _WIRE_FIXED32:
                stream.skip(4)
            else:
                raise ValueError(f"wire type không hỗ trợ trong index SCIP: {wire}")


def validate_scip_file(path: str | Path) -> ScipMetadata:
    """Xác nhận toàn bộ tệp SCIP nhị phân parse protobuf hợp lệ (dùng trước atomic swap hoặc nhập sẵn)."""
    file_path = Path(path)
    if not file_path.is_file() or file_path.stat().st_size == 0:
        raise ValueError("Tệp index SCIP rỗng hoặc không tồn tại")
    metadata = read_index_metadata(file_path)
    saw_field = bool(metadata.project_root or metadata.tool_info is not None)
    for _doc in iter_documents(file_path):
        saw_field = True
    if not saw_field:
        raise ValueError("Tệp SCIP không chứa metadata hoặc document hợp lệ")
    return metadata


def iter_documents(path: str | Path) -> Iterator[Document]:
    """Yield từng `Document` của message `Index` ở tầng ngoài, đọc tệp theo khối.

    Trường `documents` (số 2) là length-delimited nên mỗi Document được đọc và
    parse riêng; metadata/các trường khác được bỏ qua theo wire type mà không
    nạp vào RAM. Document lớn hơn `MAX_DOCUMENT_BYTES` hoặc varint hỏng bị
    ném `ValueError` rõ ràng.
    """
    with Path(path).open("rb") as raw:
        stream = _Stream(raw)
        while True:
            tag = stream.read_varint()
            if tag is None:
                return
            field, wire = tag >> 3, tag & 0x7
            if field == 0:
                raise ValueError("số trường protobuf bằng 0 trong index SCIP")
            if wire == _WIRE_VARINT:
                stream.read_required_varint()
            elif wire == _WIRE_LENGTH:
                length = stream.read_required_varint()
                if field == 2:
                    if length > MAX_DOCUMENT_BYTES:
                        raise ValueError(
                            f"Document SCIP lớn hơn {MAX_DOCUMENT_BYTES // (1024 * 1024)} MiB: {length} byte")
                    yield _parse_document(stream.read_exact(length))
                else:
                    stream.skip(length)
            elif wire == _WIRE_FIXED64:
                stream.skip(8)
            elif wire == _WIRE_FIXED32:
                stream.skip(4)
            else:
                raise ValueError(f"wire type không hỗ trợ trong index SCIP: {wire}")
