"""Phân tích & liên kết 6 loại kênh giao tiếp xuyên tiến trình (G025 E03, 0 USD, tất định).

6 loại kênh được mô hình hoá tách biệt:
1. `ipc_invoke`   (request/response RPC: `ipcRenderer.invoke` ↔ `ipcMain.handle`, `invoke` ↔ `tauri::command`)
2. `ipc_event`    (one-way event: `ipcRenderer.send`/`webContents.send`/`emit` ↔ `ipcMain.on`/`ipcRenderer.on`/`listen`)
3. `graphql`      (theo `(operation_type, field, namespace)`: `query`/`mutation`/`subscription`)
4. `grpc`         (theo `(package, service, method)` từ `.proto` và stub/servicer)
5. `queue_topic`  (theo `(queue_system, topic, namespace)`: Kafka, RabbitMQ, BullMQ, NATS, Redis)
6. `websocket`    (theo `(ws_connection, ws_event)`: Socket.IO / WebSocket namespace + event)

Nguyên tắc khóa cứng:
- Không ghép chéo 2 namespace/hệ thống/package/kết nối trùng tên.
- Event một chiều luôn giữ `one_way=True, has_response_edge=False` (không vẽ cạnh phản hồi giả).
- Kênh thiếu đầu gửi hoặc đầu nhận giữ riêng ở `unlinked_channels`.
- `protocol_status` luôn ghi đủ 6 loại kênh trong danh mục.
- Tuân thủ `keep_file` (`SourcePolicy`), `read_contained_text` và `escape_display_identifier`.
"""
from __future__ import annotations

import os
import posixpath
import re
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.storage.store.graph_store import GraphStore

CHANNEL_TYPES: tuple[str, ...] = (
    "ipc_invoke",
    "ipc_event",
    "graphql",
    "grpc",
    "queue_topic",
    "websocket",
)

_MAX_FILE_BYTES = 1_500_000
_EXTRA_DISCOVERY_EXTS = frozenset({".proto", ".graphql", ".gql"})
_SKIP_DIRS = frozenset({".git", ".nexgraph", "node_modules", "dist", "build", ".venv", "venv", "__pycache__"})
_MAX_EXTRA_FILES = 200
_SCAN_LANGS = frozenset({
    "typescript", "javascript", "python", "go", "java", "kotlin", "rust", "csharp", "vue", "svelte",
})


@dataclass
class _RawEndpoint:
    channel_type: str
    match_key: tuple[str, ...]
    key_label: str
    role: str  # 'sender' | 'receiver' | 'responder'
    file: str
    line: int
    symbol_id: str | None
    label: str
    namespace: str | None = None
    one_way: bool = True
    schema_ref: str | None = None
    confidence: str = "EXTRACTED"
    extra: dict[str, Any] = field(default_factory=dict)


def _line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _read_safe(root: Path, rel: str, keep_file: Callable[[str], bool] | None) -> str | None:
    if not rel or rel == EXTERNAL_FILE:
        return None
    if keep_file is not None and not keep_file(rel):
        return None
    try:
        _, text = read_contained_text(root, rel, max_bytes=_MAX_FILE_BYTES)
        return text
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return None


def _file_service_namespace(rel: str) -> str | None:
    parts = rel.split("/")
    if len(parts) >= 2 and parts[0] in ("services", "apps", "packages", "microservices", "modules"):
        return parts[1]
    return None


def _enclosing_symbol(
    file_nodes: list[tuple[str, str, int, int]],
    line: int,
    fallback_file: str,
) -> tuple[str | None, str]:
    for nid, label, ls, le in file_nodes:
        if ls <= line <= le:
            return nid, escape_display_identifier(label.removesuffix("()"))
    return None, escape_display_identifier(posixpath.basename(fallback_file))


def _load_file_symbols(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[tuple[str, str]], dict[str, list[tuple[str, str, int, int]]]]:
    files: list[tuple[str, str]] = []
    allowed_fids: dict[int, str] = {}
    for r in store.conn.execute(
        "SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi"
    ):
        rel = str(r["duong_dan_tuong_doi"])
        if rel == EXTERNAL_FILE or "://" in rel:
            continue
        if keep_file is not None and not keep_file(rel):
            continue
        allowed_fids[int(r["ma_tep"])] = rel
        lang = str(r["ngon_ngu"])
        if lang in _SCAN_LANGS or posixpath.splitext(rel)[1].lower() in _EXTRA_DISCOVERY_EXTS:
            files.append((rel, lang))

    syms: dict[str, list[tuple[str, str, int, int]]] = defaultdict(list)
    for r in store.conn.execute(
        "SELECT id_nut, loai_nut, nhan, dong_bat_dau, dong_ket_thuc, ma_tep FROM nut"
        " WHERE ma_tep IS NOT NULL AND loai_nut IN ('function', 'method', 'class', 'widget', 'screen')"
        " ORDER BY ma_tep, dong_bat_dau, id_nut"
    ):
        sym_rel = allowed_fids.get(int(r["ma_tep"]))
        if sym_rel is None:
            continue
        ls = int(r["dong_bat_dau"] or 1)
        le = int(r["dong_ket_thuc"] or ls)
        syms[sym_rel].append((str(r["id_nut"]), str(r["nhan"]), ls, le))
    for rel in syms:
        syms[rel].sort(key=lambda item: (item[3] - item[2], item[2], item[0]))
    return files, syms


def _discover_extra_schema_files(
    root: Path,
    known: set[str],
    keep_file: Callable[[str], bool] | None,
) -> list[tuple[str, str]]:
    found: list[tuple[str, str]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in _SKIP_DIRS and not d.startswith("."))
        rel_dir = os.path.relpath(dirpath, root).replace(os.sep, "/")
        for name in sorted(filenames):
            ext = posixpath.splitext(name)[1].lower()
            if ext not in _EXTRA_DISCOVERY_EXTS:
                continue
            rel = name if rel_dir == "." else f"{rel_dir}/{name}"
            if rel in known or (keep_file is not None and not keep_file(rel)):
                continue
            lang = "proto" if ext == ".proto" else "graphql"
            found.append((rel, lang))
            if len(found) >= _MAX_EXTRA_FILES:
                return found
    return found


# ── 1 & 2. IPC Invoke vs IPC Event ──────────────────────────────────────────────────────────────

_IPC_INVOKE_SEND_RE = re.compile(
    r"""\b(?:ipcRenderer|electronIpc)\s*\.\s*invoke\s*(?:<[^>]*>)?\s*\(\s*(['"`])([^'"`\n]+)\1"""
)
_TAURI_INVOKE_RE = re.compile(r"""\binvoke\s*(?:<[^>]*>)?\s*\(\s*(['"`])([^'"`\n]+)\1""")
_IPC_INVOKE_HANDLE_RE = re.compile(
    r"""\b(?:ipcMain\s*\.\s*handle(?:Once)?|onTrusted|onFrom|ctx\.on)\s*\(\s*(['"`])([^'"`\n]+)\1"""
)
_TAURI_CMD_RE = re.compile(r"""#\[tauri::command\]\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)""")

_IPC_EVENT_SEND_RE = re.compile(
    r"""\b(?:ipcRenderer|webContents|win\.webContents|mainWindow\.webContents)\s*\.\s*send\s*\(\s*(['"`])([^'"`\n]+)\1"""
)
_TAURI_EMIT_RE = re.compile(r"""\b(?:app\.emit|emit)\s*\(\s*(['"`])([^'"`\n]+)\1""")
_IPC_EVENT_RECV_RE = re.compile(
    r"""\b(?:ipcMain|ipcRenderer)\s*\.\s*(?:on|once)\s*\(\s*(['"`])([^'"`\n]+)\1"""
)
_TAURI_LISTEN_RE = re.compile(r"""\blisten\s*(?:<[^>]*>)?\s*\(\s*(['"`])([^'"`\n]+)\1""")


def _extract_ipc_endpoints(
    rel: str,
    text: str,
    file_syms: list[tuple[str, str, int, int]],
    out: list[_RawEndpoint],
) -> None:
    ns = _file_service_namespace(rel)
    scope_key = ns or ""

    def emit(ctype: str, channel: str, role: str, offset: int, *, one_way: bool) -> None:
        line = _line_of(text, offset)
        sym_id, sym_lbl = _enclosing_symbol(file_syms, line, rel)
        ch_esc = escape_display_identifier(channel.strip())
        out.append(_RawEndpoint(
            channel_type=ctype,
            match_key=(ctype, ch_esc, scope_key),
            key_label=ch_esc,
            role=role,
            file=rel,
            line=line,
            symbol_id=sym_id,
            label=sym_lbl,
            namespace=ns,
            one_way=one_way,
            extra={"ipc_channel": ch_esc},
        ))

    for m in _IPC_INVOKE_SEND_RE.finditer(text):
        emit("ipc_invoke", m.group(2), "sender", m.start(), one_way=False)
    if "@tauri-apps" in text or "tauri" in text.lower():
        for m in _TAURI_INVOKE_RE.finditer(text):
            emit("ipc_invoke", m.group(2), "sender", m.start(), one_way=False)
        for m in _TAURI_CMD_RE.finditer(text):
            emit("ipc_invoke", m.group(1), "responder", m.start(), one_way=False)
        for m in _TAURI_EMIT_RE.finditer(text):
            emit("ipc_event", m.group(2), "sender", m.start(), one_way=True)
        for m in _TAURI_LISTEN_RE.finditer(text):
            emit("ipc_event", m.group(2), "receiver", m.start(), one_way=True)
    for m in _IPC_INVOKE_HANDLE_RE.finditer(text):
        emit("ipc_invoke", m.group(2), "responder", m.start(), one_way=False)
    for m in _IPC_EVENT_SEND_RE.finditer(text):
        emit("ipc_event", m.group(2), "sender", m.start(), one_way=True)
    for m in _IPC_EVENT_RECV_RE.finditer(text):
        emit("ipc_event", m.group(2), "receiver", m.start(), one_way=True)


# ── 3. GraphQL (operation_type + field + namespace) ─────────────────────────────────────────────

_GQL_BLOCK_RE = re.compile(r"""(?:gql|graphql)\s*(?:\(\s*)?`([\s\S]*?)`""", re.MULTILINE)
_GQL_OP_RE = re.compile(
    r"""\b(query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)?(?:\s*\([^)]*\))?\s*\{\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*:\s*)?([A-Za-z_][A-Za-z0-9_]*)"""
)
_GQL_SHORTHAND_OP_RE = re.compile(r"""^\s*\{\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*:\s*)?([A-Za-z_][A-Za-z0-9_]*)\b""")
_GQL_SDL_TYPE_RE = re.compile(r"""\btype\s+(Query|Mutation|Subscription)\s*\{([^}]*)\}""", re.DOTALL)
_GQL_SDL_FIELD_RE = re.compile(r"""^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:\([^)]*\))?[ \t]*:""", re.MULTILINE)
# Hỗ trợ cả NestJS `@Query(() => [User], { name: 'users' })` (có ngoặc lồng `() => ...`) lẫn `@Query('orders')`.
_GQL_DECORATOR_RE = re.compile(
    r"""@(Query|Mutation|Subscription)\s*\(([^;\n]*(?:\n[^;\n]*){0,2}?)\)[\s\S]{0,160}?(?:async\s+)?(?:def\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\("""
)
_GQL_HINT_RE = re.compile(r"\b(?:graphql|apollo|mercurius|strawberry|graphene|@nestjs/graphql|urql|relay)\b", re.IGNORECASE)
_GQL_NS_RE = re.compile(r"""\b(?:endpoint|schemaNamespace|graphqlPath)\s*[:=]\s*(['"])([^'"]+)\1""")
_GQL_PATH_NS_RE = re.compile(r"""\bpath\s*[:=]\s*(['"])([^'"]+)\1""")


def _extract_graphql_endpoints(
    rel: str,
    text: str,
    file_syms: list[tuple[str, str, int, int]],
    out: list[_RawEndpoint],
) -> None:
    ns_m = _GQL_NS_RE.search(text)
    if ns_m is None and _GQL_HINT_RE.search(text):
        ns_m = _GQL_PATH_NS_RE.search(text)
    ns = ns_m.group(2).strip() if ns_m else _file_service_namespace(rel)
    ns_key = ns or ""

    def emit(op_type: str, op_name: str | None, field_name: str, role: str, offset: int, schema_ref: str | None = None) -> None:
        line = _line_of(text, offset)
        sym_id, sym_lbl = _enclosing_symbol(file_syms, line, rel)
        ftype = op_type.lower()
        f_esc = escape_display_identifier(field_name)
        o_esc = escape_display_identifier(op_name) if op_name else f_esc
        one_way = ftype == "subscription"
        out.append(_RawEndpoint(
            channel_type="graphql",
            match_key=("graphql", ftype, f_esc, ns_key),
            key_label=f"{ftype} {f_esc}",
            role=role,
            file=rel,
            line=line,
            symbol_id=sym_id,
            label=sym_lbl,
            namespace=ns,
            one_way=one_way,
            schema_ref=schema_ref,
            extra={
                "graphql_operation_type": ftype,
                "graphql_operation": o_esc,
                "graphql_field": f_esc,
            },
        ))

    if rel.endswith((".graphql", ".gql")):
        for m_sdl in _GQL_SDL_TYPE_RE.finditer(text):
            op_type = m_sdl.group(1).lower()
            body = m_sdl.group(2)
            for fm in _GQL_SDL_FIELD_RE.finditer(body):
                emit(op_type, None, fm.group(1), "receiver" if op_type == "subscription" else "responder", m_sdl.start(2) + fm.start(), schema_ref=rel)
        for m_op in _GQL_OP_RE.finditer(text):
            emit(m_op.group(1), m_op.group(2), m_op.group(3), "sender", m_op.start())
        return

    for blk in _GQL_BLOCK_RE.finditer(text):
        body = blk.group(1)
        matched_op = False
        for m_op in _GQL_OP_RE.finditer(body):
            matched_op = True
            emit(m_op.group(1), m_op.group(2), m_op.group(3), "sender", blk.start(1) + m_op.start())
        if not matched_op:
            m_short = _GQL_SHORTHAND_OP_RE.match(body)
            if m_short:
                emit("query", None, m_short.group(1), "sender", blk.start(1) + m_short.start())

    for dm in _GQL_DECORATOR_RE.finditer(text):
        op_type = dm.group(1).lower()
        args = dm.group(2) or ""
        name_opt_m = re.search(r"""\bname\s*:\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]""", args)
        plain_m = re.search(r"""^\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]""", args)
        field_name = (name_opt_m.group(1) if name_opt_m else None) or (plain_m.group(1) if plain_m else dm.group(3))
        emit(op_type, None, field_name, "receiver" if op_type == "subscription" else "responder", dm.start())


# ── 4. gRPC (package + service + method) ────────────────────────────────────────────────────────

_PROTO_PKG_RE = re.compile(r"""^[ \t]*package[ \t]+([A-Za-z0-9_.]+)[ \t]*;""", re.MULTILINE)
_PROTO_SVC_RE = re.compile(r"""\bservice\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^}]*)\}""", re.DOTALL)
_PROTO_RPC_RE = re.compile(r"""\brpc\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*(?:stream\s+)?([A-Za-z0-9_.]+)\s*\)\s+returns\s*\(\s*(?:stream\s+)?([A-Za-z0-9_.]+)\s*\)""")
_GRPC_METHOD_DEC_RE = re.compile(
    r"""@GrpcMethod\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*(?:,\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"])?\s*\)[\s\S]{0,120}?(?:async\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\("""
)
_GRPC_PKG_OPT_RE = re.compile(r"""\bpackage\s*:\s*['"]([A-Za-z0-9_.]+)['"]""")
_GRPC_CLIENT_SVC_RE = re.compile(
    r"""\bgetService\s*<\s*([A-Za-z_][A-Za-z0-9_]*)\s*>\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)"""
)
_GRPC_PY_SERVICER_RE = re.compile(r"""\bclass\s+[A-Za-z_][A-Za-z0-9_]*\s*\(\s*(?:[A-Za-z0-9_]+\.)?([A-Za-z_][A-Za-z0-9_]*)Servicer\s*\)""")


@dataclass(frozen=True)
class _ProtoRpc:
    package: str
    service: str
    method: str
    file: str
    line: int
    one_way: bool


def _parse_proto_rpcs(proto_texts: dict[str, str]) -> list[_ProtoRpc]:
    rpcs: list[_ProtoRpc] = []
    for rel, text in sorted(proto_texts.items()):
        m_pkg = _PROTO_PKG_RE.search(text)
        pkg = m_pkg.group(1).strip() if m_pkg else "default"
        for m_svc in _PROTO_SVC_RE.finditer(text):
            svc_name = m_svc.group(1)
            body = m_svc.group(2)
            for m_rpc in _PROTO_RPC_RE.finditer(body):
                rpcs.append(_ProtoRpc(
                    package=pkg,
                    service=svc_name,
                    method=m_rpc.group(1),
                    file=rel,
                    line=_line_of(text, m_svc.start(2) + m_rpc.start()),
                    one_way=False,
                ))
    return rpcs


def _resolve_proto_package_for_file(
    rel: str,
    text: str,
    service_name: str,
    proto_by_service: dict[str, list[_ProtoRpc]],
) -> str | None:
    m_pkg = _GRPC_PKG_OPT_RE.search(text)
    if m_pkg:
        return m_pkg.group(1).strip()
    cands = proto_by_service.get(service_name, [])
    if not cands:
        return None
    pkgs = sorted({c.package for c in cands})
    if len(pkgs) == 1:
        return pkgs[0]
    # Khớp theo tên thư mục/import hoặc namespace tệp khi có nhiều `.proto` trùng service name
    svc_ns = _file_service_namespace(rel)
    for c in cands:
        if c.package in text or c.package.replace(".", "/") in text or (svc_ns and svc_ns in c.package):
            return c.package
    return None


def _extract_grpc_endpoints(
    files_texts: list[tuple[str, str, str]],
    syms_by_file: dict[str, list[tuple[str, str, int, int]]],
    out: list[_RawEndpoint],
) -> None:
    proto_texts = {rel: text for rel, lang, text in files_texts if lang == "proto" or rel.endswith(".proto")}
    rpcs = _parse_proto_rpcs(proto_texts)
    proto_by_service: dict[str, list[_ProtoRpc]] = defaultdict(list)
    for rpc in rpcs:
        proto_by_service[rpc.service].append(rpc)

    for rel, _lang, text in files_texts:
        if rel.endswith(".proto"):
            continue
        file_syms = syms_by_file.get(rel, [])

        # NestJS `@GrpcMethod('Service', 'Method')`
        for dm in _GRPC_METHOD_DEC_RE.finditer(text):
            svc = dm.group(1)
            meth = dm.group(2) or dm.group(3)
            pkg = _resolve_proto_package_for_file(rel, text, svc, proto_by_service) or (_file_service_namespace(rel) or "default")
            line = _line_of(text, dm.start())
            sym_id, sym_lbl = _enclosing_symbol(file_syms, line, rel)
            out.append(_RawEndpoint(
                channel_type="grpc",
                match_key=("grpc", pkg, svc, meth),
                key_label=f"{pkg}.{svc}/{meth}",
                role="responder",
                file=rel,
                line=line,
                symbol_id=sym_id,
                label=sym_lbl,
                namespace=pkg,
                one_way=False,
                schema_ref=next((r.file for r in proto_by_service.get(svc, []) if r.package == pkg), None),
                extra={"grpc_package": pkg, "grpc_service": svc, "grpc_method": meth},
            ))

        # Python `*Servicer`
        for sm in _GRPC_PY_SERVICER_RE.finditer(text):
            svc = sm.group(1)
            pkg = _resolve_proto_package_for_file(rel, text, svc, proto_by_service) or (_file_service_namespace(rel) or "default")
            for rpc in proto_by_service.get(svc, []):
                if rpc.package != pkg:
                    continue
                m_def = re.search(rf"\bdef\s+{re.escape(rpc.method)}\s*\(", text)
                if m_def:
                    line = _line_of(text, m_def.start())
                    sym_id, sym_lbl = _enclosing_symbol(file_syms, line, rel)
                    out.append(_RawEndpoint(
                        channel_type="grpc",
                        match_key=("grpc", pkg, svc, rpc.method),
                        key_label=f"{pkg}.{svc}/{rpc.method}",
                        role="responder",
                        file=rel,
                        line=line,
                        symbol_id=sym_id,
                        label=sym_lbl,
                        namespace=pkg,
                        one_way=False,
                        schema_ref=rpc.file,
                        extra={"grpc_package": pkg, "grpc_service": svc, "grpc_method": rpc.method},
                    ))

        # Client stubs (`getService<Svc>('Svc')` hoặc `pb2_grpc.SvcStub`)
        for cm in _GRPC_CLIENT_SVC_RE.finditer(text):
            svc = cm.group(2)
            pkg = _resolve_proto_package_for_file(rel, text, svc, proto_by_service) or (_file_service_namespace(rel) or "default")
            for rpc in proto_by_service.get(svc, []):
                if rpc.package != pkg:
                    continue
                m_call = re.search(rf"\.\s*{re.escape(rpc.method)}\s*\(", text)
                if m_call:
                    line = _line_of(text, m_call.start())
                    sym_id, sym_lbl = _enclosing_symbol(file_syms, line, rel)
                    out.append(_RawEndpoint(
                        channel_type="grpc",
                        match_key=("grpc", pkg, svc, rpc.method),
                        key_label=f"{pkg}.{svc}/{rpc.method}",
                        role="sender",
                        file=rel,
                        line=line,
                        symbol_id=sym_id,
                        label=sym_lbl,
                        namespace=pkg,
                        one_way=False,
                        schema_ref=rpc.file,
                        extra={"grpc_package": pkg, "grpc_service": svc, "grpc_method": rpc.method},
                    ))


# ── 5. Queue / Topic (system + topic + namespace) ───────────────────────────────────────────────

_QUEUE_NS_OPT_RE = re.compile(r"""\b(?:namespace|vhost|prefix|cluster|tenant|broker)\s*[:=]\s*(['"])([^'"]+)\1""")
_KAFKA_SEND_RE = re.compile(r"""\bproducer\s*\.\s*send\s*\(\s*\{[^}]{0,240}?\btopic\s*:\s*(['"])([^'"]+)\1([^}]*)\}""", re.DOTALL)
_KAFKA_SUB_RE = re.compile(r"""\bconsumer\s*\.\s*subscribe\s*\(\s*\{[^}]{0,240}?\btopic\s*:\s*(['"])([^'"]+)\1([^}]*)\}""", re.DOTALL)
_NEST_EVENT_PAT_RE = re.compile(r"""@EventPattern\s*\(\s*(['"])([^'"]+)\1(?:\s*,\s*\{([^}]*)\})?""")
_NEST_MSG_PAT_RE = re.compile(r"""@MessagePattern\s*\(\s*(['"])([^'"]+)\1(?:\s*,\s*\{([^}]*)\})?""")
_CLIENT_EMIT_SEND_RE = re.compile(r"""\b(?:kafkaClient|natsClient|rmqClient|brokerClient|client|bus|mq)\s*\.\s*(emit|send|publish)\s*\(\s*(['"])([^'"]+)\2(?:\s*,\s*[^,\n]+)?(?:\s*,\s*\{([^}]*)\})?""")
_BULL_QUEUE_RE = re.compile(r"""(?:@InjectQueue|new\s+Queue)\s*\(\s*(['"])([^'"]+)\1(?:\s*,\s*\{([^}]*)\})?""")
_BULL_PROC_RE = re.compile(r"""(?:@Processor|new\s+Worker)\s*\(\s*(['"])([^'"]+)\1(?:\s*,\s*[^,\n]*\{([^}]*)\})?""")
_AMQP_PUB_RE = re.compile(r"""\bchannel\s*\.\s*(?:publish|sendToQueue)\s*\(\s*(['"])([^'"]+)\1""")
_AMQP_CONSUME_RE = re.compile(r"""\bchannel\s*\.\s*consume\s*\(\s*(['"])([^'"]+)\1""")
_NATS_REDIS_PUB_RE = re.compile(r"""\b(?:nc|nats|redis|pubsub)\s*\.\s*publish\s*\(\s*(['"])([^'"]+)\1""")
_NATS_REDIS_SUB_RE = re.compile(r"""\b(?:nc|nats|redis|pubsub)\s*\.\s*subscribe\s*\(\s*(['"])([^'"]+)\1""")


def _infer_queue_system(text: str, default: str | None = "kafka") -> str | None:
    low = text.lower()
    if "bullmq" in low or "@nestjs/bull" in low:
        return "bullmq"
    if "amqplib" in low or "rabbitmq" in low or "pika" in low or "transport.rmq" in low:
        return "rabbitmq"
    if "nats" in low:
        return "nats"
    if "ioredis" in low or "redis" in low:
        return "redis"
    if "kafkajs" in low or "kafka" in low or "transport.kafka" in low or "@nestjs/microservices" in low or "clientproxy" in low:
        return "kafka"
    return default


def _extract_queue_endpoints(
    rel: str,
    text: str,
    file_syms: list[tuple[str, str, int, int]],
    out: list[_RawEndpoint],
) -> None:
    explicit_sys = _infer_queue_system(text, default=None)
    file_sys = explicit_sys or "kafka"
    file_ns_m = _QUEUE_NS_OPT_RE.search(text)
    file_ns = file_ns_m.group(2).strip() if file_ns_m else None

    def emit(system: str, topic: str, role: str, offset: int, opt_chunk: str = "", *, one_way: bool = True) -> None:
        line = _line_of(text, offset)
        sym_id, sym_lbl = _enclosing_symbol(file_syms, line, rel)
        m_ns = _QUEUE_NS_OPT_RE.search(opt_chunk) if opt_chunk else None
        ns = m_ns.group(2).strip() if m_ns else file_ns
        t_esc = escape_display_identifier(topic.strip())
        ns_key = ns or ""
        label_prefix = f"{system}:{ns_key}:" if ns_key else f"{system}:"
        out.append(_RawEndpoint(
            channel_type="queue_topic",
            match_key=("queue_topic", system, t_esc, ns_key),
            key_label=f"{label_prefix}{t_esc}",
            role=role,
            file=rel,
            line=line,
            symbol_id=sym_id,
            label=sym_lbl,
            namespace=ns,
            one_way=one_way,
            extra={"queue_system": system, "queue_topic": t_esc},
        ))

    for m in _KAFKA_SEND_RE.finditer(text):
        emit("kafka", m.group(2), "sender", m.start(), m.group(3), one_way=True)
    for m in _KAFKA_SUB_RE.finditer(text):
        emit("kafka", m.group(2), "receiver", m.start(), m.group(3), one_way=True)
    for m in _NEST_EVENT_PAT_RE.finditer(text):
        emit(file_sys, m.group(2), "receiver", m.start(), m.group(3) or "", one_way=True)
    for m in _NEST_MSG_PAT_RE.finditer(text):
        emit(file_sys, m.group(2), "responder", m.start(), m.group(3) or "", one_way=False)
    for m in _CLIENT_EMIT_SEND_RE.finditer(text):
        recv_name = m.group(0).split(".", 1)[0].strip()
        if recv_name == "client" and explicit_sys is None:
            continue  # tránh nhận nhầm `client.emit(...)` chung (Socket/EventEmitter) thành Kafka
        is_one_way = m.group(1).lower() in ("emit", "publish")
        emit(file_sys, m.group(3), "sender", m.start(), m.group(4) or "", one_way=is_one_way)
    for m in _BULL_QUEUE_RE.finditer(text):
        emit("bullmq", m.group(2), "sender", m.start(), m.group(3) or "", one_way=True)
    for m in _BULL_PROC_RE.finditer(text):
        emit("bullmq", m.group(2), "receiver", m.start(), m.group(3) or "", one_way=True)
    for m in _AMQP_PUB_RE.finditer(text):
        emit("rabbitmq", m.group(2), "sender", m.start(), one_way=True)
    for m in _AMQP_CONSUME_RE.finditer(text):
        emit("rabbitmq", m.group(2), "receiver", m.start(), one_way=True)
    for m in _NATS_REDIS_PUB_RE.finditer(text):
        sys_name = "nats" if m.group(0).lstrip().startswith(("nc", "nats")) else "redis"
        emit(sys_name, m.group(2), "sender", m.start(), one_way=True)
    for m in _NATS_REDIS_SUB_RE.finditer(text):
        sys_name = "nats" if m.group(0).lstrip().startswith(("nc", "nats")) else "redis"
        emit(sys_name, m.group(2), "receiver", m.start(), one_way=True)


# ── 6. WebSocket (connection/namespace + event) ─────────────────────────────────────────────────

_WS_CONN_RE = re.compile(
    r"""(?:@WebSocketGateway\s*\(\s*\{[^}]*?\bnamespace\s*:\s*(['"])([^'"]+)\1|"""
    r"""\bio\s*(?:\.\s*of)?\s*\(\s*(['"])([^'"]+)\3|"""
    r"""new\s+WebSocket\s*\(\s*(['"`])([^'"`]+)\5)"""
)
_WS_EMIT_RE = re.compile(r"""\b(?:socket|sock|io|server|ws|wss|wsClient)\s*\.\s*(?:to\([^)]*\)\s*\.\s*)?(emit|emitWithAck)\s*\(\s*(['"])([^'"]+)\2([^\n;]*)""")
_WS_ON_RE = re.compile(r"""\b(?:socket|sock|io|ws|wss|wsClient)\s*\.\s*(?:on|once)\s*\(\s*(['"])([^'"]+)\1""")
_WS_SUB_DEC_RE = re.compile(r"""@SubscribeMessage\s*\(\s*(['"])([^'"]+)\1\s*\)""")
_WS_BUILTIN_EVENTS = frozenset({"connection", "connect", "disconnect", "error", "open", "close", "message"})


def _extract_ws_endpoints(
    rel: str,
    text: str,
    file_syms: list[tuple[str, str, int, int]],
    out: list[_RawEndpoint],
) -> None:
    conns: list[tuple[int, str]] = []
    for cm in _WS_CONN_RE.finditer(text):
        val = cm.group(2) or cm.group(4) or cm.group(6)
        if val:
            conns.append((cm.start(), val.strip()))

    def conn_at(offset: int) -> str:
        chosen = next((c for off, c in reversed(conns) if off <= offset), None)
        return chosen or (conns[0][1] if conns else "/default")

    def emit(conn_name: str, ev: str, role: str, offset: int, *, one_way: bool) -> None:
        if ev in _WS_BUILTIN_EVENTS and role == "receiver" and ev == "connection":
            return
        line = _line_of(text, offset)
        sym_id, sym_lbl = _enclosing_symbol(file_syms, line, rel)
        c_esc = escape_display_identifier(conn_name)
        e_esc = escape_display_identifier(ev)
        out.append(_RawEndpoint(
            channel_type="websocket",
            match_key=("websocket", c_esc, e_esc),
            key_label=f"{c_esc}:{e_esc}",
            role=role,
            file=rel,
            line=line,
            symbol_id=sym_id,
            label=sym_lbl,
            namespace=c_esc,
            one_way=one_way,
            extra={"ws_connection": c_esc, "ws_event": e_esc},
        ))

    for m in _WS_EMIT_RE.finditer(text):
        has_ack = m.group(1) == "emitWithAck" or bool(re.search(r",\s*(?:\([^)]*\)|[A-Za-z_]\w*)\s*=>", m.group(4)))
        emit(conn_at(m.start()), m.group(3), "sender", m.start(), one_way=not has_ack)
    for m in _WS_ON_RE.finditer(text):
        if m.group(2) == "connection":
            continue
        emit(conn_at(m.start()), m.group(2), "receiver", m.start(), one_way=True)
    for m in _WS_SUB_DEC_RE.finditer(text):
        emit(conn_at(m.start()), m.group(2), "receiver", m.start(), one_way=True)


# ── Assembly ────────────────────────────────────────────────────────────────────────────────────

def _build_channel_item(idx: int, eps: list[_RawEndpoint]) -> tuple[dict[str, Any], bool]:
    first = eps[0]
    senders = [
        {
            "id": f"ep:{first.channel_type}:{idx}:s:{s_i}",
            "role": "sender",
            "symbol_id": ep.symbol_id,
            "label": ep.label,
            "service_namespace": ep.namespace,
            "file": ep.file,
            "line": ep.line,
            "confidence": ep.confidence,
        }
        for s_i, ep in enumerate(ep for ep in eps if ep.role == "sender")
    ]
    receivers = [
        {
            "id": f"ep:{first.channel_type}:{idx}:r:{r_i}",
            "role": ep.role,
            "symbol_id": ep.symbol_id,
            "label": ep.label,
            "service_namespace": ep.namespace,
            "file": ep.file,
            "line": ep.line,
            "confidence": ep.confidence,
        }
        for r_i, ep in enumerate(ep for ep in eps if ep.role in ("receiver", "responder"))
    ]

    # Với event một chiều (`ipc_event`, `graphql subscription`, `queue_topic` emit/pub, `websocket` one-way):
    # nếu bất kỳ đầu nào đánh dấu một chiều (hoặc không có responder) thì `one_way=True, has_response_edge=False`.
    if first.channel_type == "ipc_event":
        one_way = True
    elif first.channel_type == "ipc_invoke":
        one_way = False
    else:
        one_way = all(ep.one_way for ep in eps)

    linked = bool(senders and receivers)
    has_response_edge = (not one_way) and linked

    missing: list[str] = []
    blocking: list[str] = []
    if not receivers:
        missing.append("missing_receiver")
    if not senders:
        blocking.append("missing_sender")

    item: dict[str, Any] = {
        "id": f"channel:{first.channel_type}:{idx}",
        "channel_type": first.channel_type,
        "key_label": first.key_label,
        "namespace": first.namespace,
        "one_way": one_way,
        "has_response_edge": has_response_edge,
        "senders": senders,
        "receivers": receivers,
        "schema_ref": next((ep.schema_ref for ep in eps if ep.schema_ref), None),
        "missing_consumers": missing,
        "blocking_points": blocking,
        "confidence": "EXTRACTED" if linked else "INFERRED",
    }
    for ep in eps:
        for k, v in ep.extra.items():
            item.setdefault(k, v)
    return item, linked


def extract_cross_service_channels(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Quét toàn kho theo 6 loại kênh E03 (không ghép chéo namespace, tôn trọng `keep_file`)."""
    root_resolved = Path(root).resolve()
    known_files, syms_by_file = _load_file_symbols(store, keep_file)
    known_set = {rel for rel, _ in known_files}
    all_files = [*known_files, *_discover_extra_schema_files(root_resolved, known_set, keep_file)]

    files_texts: list[tuple[str, str, str]] = []
    for rel, lang in sorted(all_files):
        text = _read_safe(root_resolved, rel, keep_file)
        if text:
            files_texts.append((rel, lang, text))

    endpoints: list[_RawEndpoint] = []
    for rel, lang, text in files_texts:
        if lang == "proto" or rel.endswith(".proto"):
            continue
        file_syms = syms_by_file.get(rel, [])
        if not rel.endswith((".graphql", ".gql")):
            _extract_ipc_endpoints(rel, text, file_syms, endpoints)
            _extract_queue_endpoints(rel, text, file_syms, endpoints)
            _extract_ws_endpoints(rel, text, file_syms, endpoints)
        _extract_graphql_endpoints(rel, text, file_syms, endpoints)

    _extract_grpc_endpoints(files_texts, syms_by_file, endpoints)

    grouped: dict[tuple[str, ...], list[_RawEndpoint]] = defaultdict(list)
    for ep in endpoints:
        grouped[ep.match_key].append(ep)

    channels: list[dict[str, Any]] = []
    unlinked: list[dict[str, Any]] = []
    for idx, mkey in enumerate(sorted(grouped)):
        item, linked = _build_channel_item(idx, grouped[mkey])
        if linked:
            channels.append(item)
        else:
            unlinked.append(item)

    protocol_status: list[dict[str, Any]] = []
    for ctype in CHANNEL_TYPES:
        linked_cnt = sum(1 for c in channels if c["channel_type"] == ctype)
        unlinked_cnt = sum(1 for c in unlinked if c["channel_type"] == ctype)
        protocol_status.append({
            "channel_type": ctype,
            "supported": True,
            "detected_count": linked_cnt + unlinked_cnt,
            "unlinked_count": unlinked_cnt,
            "missing_adapter_reason": None,
        })

    evidence = [
        {"file": ep["file"], "line": ep["line"], "label": ch["key_label"]}
        for ch in (channels + unlinked)[:12]
        for ep in (ch["senders"][:1] or ch["receivers"][:1])
        if ep.get("file")
    ]
    return {
        "view": "cross_service",
        "channels": channels,
        "unlinked_channels": unlinked,
        "protocol_status": protocol_status,
        "confidence": "EXTRACTED" if channels else "INFERRED",
        "evidence": evidence,
    }
