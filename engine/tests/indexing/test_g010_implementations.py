"""Kiểm thử G010 · C09: phân giải ứng viên triển khai, arity overload, barrel, DI, SCIP & LSP."""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.cross_layer import (
    find_implementation_candidates,
    implementation_neighbors_payload,
)
from nexgraph_engine.indexing.scip.proto_reader import DEFINITION_ROLE, POSITION_ENCODING_UTF16
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

PROJECT_ID = "00000000-0000-0000-0000-0000000000c9"


def _varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _tag(field: int, wire: int) -> bytes:
    return _varint((field << 3) | wire)


def _len_field(field: int, payload: bytes) -> bytes:
    return _tag(field, 2) + _varint(len(payload)) + payload


def _str_field(field: int, text: str) -> bytes:
    return _len_field(field, text.encode("utf-8"))


def _var_field(field: int, value: int) -> bytes:
    return _tag(field, 0) + _varint(value)


def _occ(symbol: str, roles: int, rng: tuple[int, int, int]) -> bytes:
    return _len_field(8, _var_field(1, rng[0]) + _var_field(2, rng[1]) + _var_field(3, rng[2])) + _str_field(2, symbol) + _var_field(3, roles)


def _sym_with_impl(symbol: str, impl_target: str) -> bytes:
    rel = _str_field(1, impl_target) + _var_field(3, 1)  # is_implementation=True
    return _str_field(1, symbol) + _len_field(4, rel)


def _doc(rel_path: str, occs: list[bytes], syms: list[bytes]) -> bytes:
    return (
        _str_field(1, rel_path)
        + b"".join(_len_field(2, o) for o in occs)
        + b"".join(_len_field(3, s) for s in syms)
        + _str_field(4, "typescript")
        + _var_field(6, POSITION_ENCODING_UTF16)
    )


def _scip_index(docs: list[bytes]) -> bytes:
    return _len_field(1, _str_field(3, "proj")) + b"".join(_len_field(2, d) for d in docs)


def test_implementation_candidates_barrel_di_scip_and_lsp_offline(tmp_path: Path) -> None:
    """C09: khớp interface xuyên barrel + DI + SCIP + LSP, giữ trạng thái tắt LSP và không giả định mọi candidate chạy."""
    root = tmp_path / "app"
    root.mkdir()
    (root / "iauth.ts").write_text("export interface AuthProvider {\n  login(user: string): boolean;\n}\n", encoding="utf-8")
    (root / "index.ts").write_text("export { AuthProvider } from './iauth';\n", encoding="utf-8")
    (root / "jwt_auth.ts").write_text(
        "import { AuthProvider } from './index';\nexport class JwtAuth implements AuthProvider {\n  login(user: string) { return true; }\n}\n",
        encoding="utf-8",
    )
    (root / "mock_auth.ts").write_text(
        "export class MockAuth {\n  login(user: string) { return false; }\n}\n",
        encoding="utf-8",
    )
    (root / "module.ts").write_text(
        "const reg = { provide: AuthProvider, useClass: MockAuth };\n",
        encoding="utf-8",
    )
    (root / "blocked_auth.ts").write_text(
        "export class SecretAuth {\n  login(user: string) { return true; }\n}\n",
        encoding="utf-8",
    )

    # SCIP khai báo Relationship(is_implementation=True) từ JwtAuth#login() -> AuthProvider#login()
    iface_sym = "scip-typescript npm app 1.0 iauth/`AuthProvider`#login()."
    jwt_sym = "scip-typescript npm app 1.0 jwt_auth/`JwtAuth`#login()."
    (root / "index.scip").write_bytes(_scip_index([
        _doc("iauth.ts", [_occ(iface_sym, DEFINITION_ROLE, (1, 2, 7))], [_str_field(1, iface_sym)]),
        _doc("jwt_auth.ts", [_occ(jwt_sym, DEFINITION_ROLE, (2, 2, 7))], [_sym_with_impl(jwt_sym, iface_sym)]),
    ]))

    conn = open_graph_db(tmp_path / "impl.db")
    store = GraphStore(conn)
    try:
        store.init_project("impl_test", False, project_id=PROJECT_ID)
        files = ["iauth.ts", "index.ts", "jwt_auth.ts", "mock_auth.ts", "module.ts", "blocked_auth.ts"]
        run = store.begin_run(files_total=len(files))
        for i, rel in enumerate(files):
            store.add_file(run, FileRec(rel, "typescript", 100, 1, f"{i:064x}"))

        iface_cls = node_id("iauth.ts", "AuthProvider", NodeKind.CLASS)
        iface_login = node_id("iauth.ts", "AuthProvider.login", NodeKind.METHOD)
        barrel_cls = node_id("index.ts", "AuthProvider", NodeKind.CLASS)
        jwt_cls = node_id("jwt_auth.ts", "JwtAuth", NodeKind.CLASS)
        jwt_login = node_id("jwt_auth.ts", "JwtAuth.login", NodeKind.METHOD)
        mock_cls = node_id("mock_auth.ts", "MockAuth", NodeKind.CLASS)
        mock_login = node_id("mock_auth.ts", "MockAuth.login", NodeKind.METHOD)
        blocked_cls = node_id("blocked_auth.ts", "SecretAuth", NodeKind.CLASS)
        blocked_login = node_id("blocked_auth.ts", "SecretAuth.login", NodeKind.METHOD)

        store.add_nodes([
            *[Node(file_node_id(r), NodeKind.FILE, r, r, file=r) for r in files],
            Node(iface_cls, NodeKind.CLASS, "AuthProvider", "iauth.ts::AuthProvider", file="iauth.ts", line_start=1, line_end=3, origin=Origin.AST),
            Node(iface_login, NodeKind.METHOD, "login", "iauth.ts::AuthProvider.login()", file="iauth.ts", line_start=2, line_end=2, origin=Origin.AST, signature="login(user: string): boolean"),
            Node(barrel_cls, NodeKind.CLASS, "AuthProvider", "index.ts::AuthProvider", file="index.ts", line_start=1, line_end=1, origin=Origin.AST),
            Node(jwt_cls, NodeKind.CLASS, "JwtAuth", "jwt_auth.ts::JwtAuth", file="jwt_auth.ts", line_start=2, line_end=4, origin=Origin.AST),
            Node(jwt_login, NodeKind.METHOD, "login", "jwt_auth.ts::JwtAuth.login()", file="jwt_auth.ts", line_start=3, line_end=3, origin=Origin.AST, signature="login(user: string)"),
            Node(mock_cls, NodeKind.CLASS, "MockAuth", "mock_auth.ts::MockAuth", file="mock_auth.ts", line_start=1, line_end=3, origin=Origin.AST),
            Node(mock_login, NodeKind.METHOD, "login", "mock_auth.ts::MockAuth.login()", file="mock_auth.ts", line_start=2, line_end=2, origin=Origin.AST, signature="login(user: string)"),
            Node(blocked_cls, NodeKind.CLASS, "SecretAuth", "blocked_auth.ts::SecretAuth", file="blocked_auth.ts", line_start=1, line_end=3, origin=Origin.AST),
            Node(blocked_login, NodeKind.METHOD, "login", "blocked_auth.ts::SecretAuth.login()", file="blocked_auth.ts", line_start=2, line_end=2, origin=Origin.AST, signature="login(user: string)"),
        ])
        store.insert_edges([
            Edge(file_node_id("index.ts"), file_node_id("iauth.ts"), EdgeType.IMPORTS, subtype="export", confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.RESOLVER, line=1),
            Edge(jwt_cls, barrel_cls, EdgeType.IMPLEMENTS, subtype="heritage.imported", confidence=Confidence.INFERRED, confidence_score=0.8, origin=Origin.RESOLVER, line=2),
            Edge(blocked_cls, iface_cls, EdgeType.IMPLEMENTS, subtype="heritage.imported", confidence=Confidence.INFERRED, confidence_score=0.8, origin=Origin.RESOLVER, line=1),
        ])
        store.commit()

        policy = SourcePolicy(root, ["blocked_auth.ts"])
        # 1. Chạy khi TẮT LSP (lsp_locations=None)
        offline = find_implementation_candidates(store, root, iface_login, source=policy)
        assert offline["lsp_enabled"] is False
        assert offline["all_execute_at_runtime"] is False
        files_found = {c["file"] for c in offline["candidates"]}
        assert files_found == {"jwt_auth.ts", "mock_auth.ts"}
        assert "blocked_auth.ts" not in files_found
        jwt_cand = next(c for c in offline["candidates"] if c["file"] == "jwt_auth.ts")
        assert set(jwt_cand["sources"]) == {"graph", "scip"}
        assert jwt_cand["resolution_level"] == "compiler_confirmed"
        assert jwt_cand["guaranteed_runtime_execution"] is False
        mock_cand = next(c for c in offline["candidates"] if c["file"] == "mock_auth.ts")
        assert "di" in mock_cand["sources"]

        # 2. Chạy khi BẬT LSP (đối chiếu Graph vs SCIP vs LSP)
        online = find_implementation_candidates(
            store,
            root,
            iface_login,
            lsp_locations=[
                {"file": "jwt_auth.ts", "line": 3, "column": 3},
                {"file": "external_lsp_only.ts", "line": 10, "column": 1},
            ],
            source=policy,
        )
        assert online["lsp_enabled"] is True
        assert online["comparison"]["overlap_count"] >= 1
        assert "external_lsp_only.ts:10" in online["comparison"]["only_lsp"]

        # 3. Helper cho get_neighbors(relations="implementations")
        payload = implementation_neighbors_payload(store, root, iface_login, source=policy)
        assert payload["total"] == 2
        assert payload["all_execute_at_runtime"] is False
        assert len(payload["implementations"]) == 2
    finally:
        conn.close()


def test_overload_arity_separation(tmp_path: Path) -> None:
    """C09: hai overload khác arity (`send(to)` vs `send(to, subject)`) không được gộp nhầm."""
    root = tmp_path / "overload"
    root.mkdir()
    (root / "notifier.ts").write_text(
        "\n".join([
            "export interface Notifier {",                 # 1
            "  send(to: string): void;",                  # 2 (arity 1)
            "  send(to: string, subject: string): void;", # 3 (arity 2)
            "}",                                          # 4
        ]) + "\n",
        encoding="utf-8",
    )
    (root / "sms.ts").write_text("export class SmsNotifier {\n  send(to: string) {}\n}\n", encoding="utf-8")
    (root / "email.ts").write_text("export class EmailNotifier {\n  send(to: string, subject: string) {}\n}\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "ov.db")
    store = GraphStore(conn)
    try:
        store.init_project("ov_test", False, project_id=PROJECT_ID)
        files = ["notifier.ts", "sms.ts", "email.ts"]
        run = store.begin_run(files_total=3)
        for i, rel in enumerate(files):
            store.add_file(run, FileRec(rel, "typescript", 100, 1, f"{i:064x}"))

        iface_cls = node_id("notifier.ts", "Notifier", NodeKind.CLASS)
        iface_send = node_id("notifier.ts", "Notifier.send", NodeKind.METHOD)
        sms_cls = node_id("sms.ts", "SmsNotifier", NodeKind.CLASS)
        sms_send = node_id("sms.ts", "SmsNotifier.send", NodeKind.METHOD)
        email_cls = node_id("email.ts", "EmailNotifier", NodeKind.CLASS)
        email_send = node_id("email.ts", "EmailNotifier.send", NodeKind.METHOD)

        store.add_nodes([
            *[Node(file_node_id(r), NodeKind.FILE, r, r, file=r) for r in files],
            Node(iface_cls, NodeKind.CLASS, "Notifier", "notifier.ts::Notifier", file="notifier.ts", line_start=1, line_end=4, origin=Origin.AST),
            Node(iface_send, NodeKind.METHOD, "send", "notifier.ts::Notifier.send()", file="notifier.ts", line_start=2, line_end=3, origin=Origin.AST, signature="send(to: string): void"),
            Node(sms_cls, NodeKind.CLASS, "SmsNotifier", "sms.ts::SmsNotifier", file="sms.ts", line_start=1, line_end=3, origin=Origin.AST),
            Node(sms_send, NodeKind.METHOD, "send", "sms.ts::SmsNotifier.send()", file="sms.ts", line_start=2, line_end=2, origin=Origin.AST, signature="send(to: string)"),
            Node(email_cls, NodeKind.CLASS, "EmailNotifier", "email.ts::EmailNotifier", file="email.ts", line_start=1, line_end=3, origin=Origin.AST),
            Node(email_send, NodeKind.METHOD, "send", "email.ts::EmailNotifier.send()", file="email.ts", line_start=2, line_end=2, origin=Origin.AST, signature="send(to: string, subject: string)"),
        ])
        store.insert_edges([
            Edge(sms_cls, iface_cls, EdgeType.IMPLEMENTS, subtype="heritage.imported", confidence=Confidence.INFERRED, confidence_score=0.8, origin=Origin.RESOLVER, line=1),
            Edge(email_cls, iface_cls, EdgeType.IMPLEMENTS, subtype="heritage.imported", confidence=Confidence.INFERRED, confidence_score=0.8, origin=Origin.RESOLVER, line=1),
        ])
        store.commit()

        res_1 = find_implementation_candidates(store, root, iface_send, line=2)
        assert len(res_1["overloads"]) == 2
        assert [c["file"] for c in res_1["candidates"]] == ["sms.ts"]
        assert [c["file"] for c in res_1["incompatible_arity"]] == ["email.ts"]

        res_2 = find_implementation_candidates(store, root, iface_send, line=3)
        assert [c["file"] for c in res_2["candidates"]] == ["email.ts"]
        assert [c["file"] for c in res_2["incompatible_arity"]] == ["sms.ts"]
    finally:
        conn.close()
