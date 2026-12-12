"""1B: Kiểm thử bộ lexer + recursive-descent parser Pascal clean-room (Apache-2.0)."""
from __future__ import annotations

import threading
from pathlib import Path

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.index.discovery import discover
from nexgraph_engine.indexing.index.generic import extract_generic
from nexgraph_engine.indexing.pascal import extract_pascal, tokenize
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore

SAMPLE_UNIT = """\
unit Orders;

interface

uses
  SysUtils,
  Pricing in 'sub/Pricing.pas';

type
  IValidatable = interface
    ['{12345678-1234-1234-1234-1234567890AB}']
    function IsValid: Boolean;
  end;

  TBaseOrder = class(TObject, IValidatable)
  private
    FId: Integer;
  public
    constructor Create(const AId: Integer);
    destructor Destroy; override;
    procedure Validate; virtual;
    function IsValid: Boolean;
  end;

  TOrderItem = record
    Sku: string;
    Qty: Integer;
  end;

  TOrderService = class(TBaseOrder)
  public
    function ProcessOrder(const Id: Integer): Boolean;
  end;

function ComputeTax(Amount: Double): Double;

implementation

{ Multi-line brace comment
  containing fake procedure FakeProc; begin end; }
(* Paren-star comment: function NotReal: Integer; *)
// Line comment: procedure AlsoIgnored;

constructor TBaseOrder.Create(const AId: Integer);
begin
  FId := AId;
end;

destructor TBaseOrder.Destroy;
begin
  inherited Destroy;
end;

procedure TBaseOrder.Validate;
var
  Msg: string;
begin
  Msg := 'don''t parse procedure FakeInString;';
  if FId <= 0 then
    raise Exception.Create(Msg);
end;

function TBaseOrder.IsValid: Boolean;
begin
  Validate;
  Result := FId > 0;
end;

function ComputeTax(Amount: Double): Double;
begin
  Result := Amount * 0.1;
end;

function TOrderService.ProcessOrder(const Id: Integer): Boolean;
var
  Tax: Double;
begin
  try
    Self.Validate;
    Tax := ComputeTax(100.0);
    ExternalAudit(Id, Tax);
    Result := IsValid;
  finally
    { done }
  end;
end;

end.
"""


def test_tokenizer_ignores_comments_and_handles_escaped_strings():
    toks = tokenize("procedure Foo; { ignore me } (* and me *) // and this\nbegin S := 'it''s ok'; end.")
    values = [t.value for t in toks if t.kind != "EOF"]
    assert values == ["procedure", "Foo", ";", "begin", "S", ":=", "it's ok", ";", "end", "."]


def test_pascal_parser_extracts_unit_types_routines_spans_and_calls():
    ext = extract_pascal("src/Orders.pas", SAMPLE_UNIT)
    by_qname = {n.qualified_name: n for n in ext.nodes}

    assert "Orders" in by_qname and by_qname["Orders"].kind == NodeKind.MODULE
    assert "IValidatable" in by_qname and by_qname["IValidatable"].kind == NodeKind.CLASS
    assert "TBaseOrder" in by_qname and by_qname["TBaseOrder"].kind == NodeKind.CLASS
    assert "TOrderItem" in by_qname and by_qname["TOrderItem"].kind == NodeKind.CLASS
    assert "TOrderService" in by_qname and by_qname["TOrderService"].kind == NodeKind.CLASS

    # Không bị đánh lừa bởi chú thích hay chuỗi ký tự
    assert "FakeProc" not in by_qname
    assert "NotReal" not in by_qname
    assert "AlsoIgnored" not in by_qname
    assert "FakeInString" not in by_qname

    # Đủ constructor, destructor, procedure, function với khoảng dòng `line_start..line_end` thực
    for qname, kind in (
        ("TBaseOrder.Create", NodeKind.METHOD),
        ("TBaseOrder.Destroy", NodeKind.METHOD),
        ("TBaseOrder.Validate", NodeKind.METHOD),
        ("TBaseOrder.IsValid", NodeKind.METHOD),
        ("TOrderService.ProcessOrder", NodeKind.METHOD),
        ("ComputeTax", NodeKind.FUNCTION),
    ):
        node = by_qname[qname]
        assert node.kind == kind
        assert node.line_start is not None and node.line_end is not None
        assert node.line_end > node.line_start, (qname, node.line_start, node.line_end)
        assert node.signature

    # `uses` -> IMPORTS refs (gồm cả `in 'sub/Pricing.pas'`)
    import_names = {r.name for r in ext.refs if r.type == EdgeType.IMPORTS}
    assert "SysUtils.pas" in import_names
    assert "sub/Pricing.pas" in import_names

    # Kế thừa & triển khai trong cùng tệp
    inherits = {(e.source, e.target) for e in ext.edges if e.type == EdgeType.INHERITS}
    implements = {(e.source, e.target) for e in ext.edges if e.type == EdgeType.IMPLEMENTS}
    assert (by_qname["TOrderService"].id, by_qname["TBaseOrder"].id) in inherits
    assert (by_qname["TBaseOrder"].id, by_qname["IValidatable"].id) in implements

    # Lời gọi CALLS trong lớp cha/con và hàm cùng tệp + lời gọi ngoài tệp
    calls = {(e.source, e.target) for e in ext.edges if e.type == EdgeType.CALLS}
    assert (by_qname["TOrderService.ProcessOrder"].id, by_qname["TBaseOrder.Validate"].id) in calls
    assert (by_qname["TOrderService.ProcessOrder"].id, by_qname["ComputeTax"].id) in calls
    assert (by_qname["TOrderService.ProcessOrder"].id, by_qname["TBaseOrder.IsValid"].id) in calls
    assert (by_qname["TBaseOrder.IsValid"].id, by_qname["TBaseOrder.Validate"].id) in calls

    call_refs = {r.name for r in ext.refs if r.type == EdgeType.CALLS}
    assert "ExternalAudit" in call_refs


def test_pascal_program_and_legacy_object_and_indexer_dispatch(tmp_path: Path):
    (tmp_path / "Helper.pas").write_text(
        "unit Helper;\ninterface\nprocedure RunHelper;\nimplementation\nprocedure RunHelper;\nbegin\nend;\nend.\n",
        encoding="utf-8",
    )
    (tmp_path / "Main.dpr").write_text(
        "program DemoApp;\nuses Helper;\ntype\n  TLegacyObj = object\n    procedure Ping;\n  end;\n"
        "procedure TLegacyObj.Ping;\nbegin\n  RunHelper;\nend;\nbegin\n  RunHelper;\nend.\n",
        encoding="utf-8",
    )
    (tmp_path / "extra.pp").write_text("unit Extra;\ninterface\nfunction AddOne(x: Integer): Integer;\nimplementation\nfunction AddOne(x: Integer): Integer;\nbegin\n  Result := x + 1;\nend;\nend.\n", encoding="utf-8")
    (tmp_path / "app.lpr").write_text("program LazApp;\nbegin\n  RunHelper;\nend.\n", encoding="utf-8")
    (tmp_path / "defs.inc").write_text("procedure IncProc;\nbegin\n  RunHelper;\nend;\n", encoding="utf-8")

    discovered = {f.rel_path: f.language for f in discover(tmp_path)}
    for rel in ("Helper.pas", "Main.dpr", "extra.pp", "app.lpr", "defs.inc"):
        assert discovered[rel] == "pascal"

    # Dispatch qua `extract_generic` phải dùng parser sạch của NexGraph (trả về khoảng dòng thực & signature)
    ext = extract_generic(tmp_path, "extra.pp", "pascal", is_test=False)
    fn = next(n for n in ext.nodes if n.label == "AddOne")
    assert fn.line_end is not None and fn.line_start is not None and fn.line_end > fn.line_start
    assert fn.signature and "AddOne" in fn.signature

    # Chạy cả Indexer + Resolver xuyên tệp: `TLegacyObj.Ping` gọi `Helper.RunHelper`
    conn = open_graph_db(tmp_path / "pascal.db")
    try:
        store = GraphStore(conn)
        store.init_project("pas-proj", has_git=False)
        res = Indexer(store, tmp_path, on_progress=lambda e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        calls = {
            (r[0], r[1])
            for r in conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'CALLS'"
            )
        }
        assert ("Main.dpr::TLegacyObj.Ping#method", "Helper.pas::RunHelper#function") in calls
        assert ("defs.inc::IncProc#function", "Helper.pas::RunHelper#function") in calls
    finally:
        conn.close()
