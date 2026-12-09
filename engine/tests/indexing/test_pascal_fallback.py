"""C-01: Kiểm thử hồi quy gỡ tree-sitter-pascal (AGPL-3.0-only) và fallback regex cho Pascal/Delphi."""
from __future__ import annotations

import importlib.util
from pathlib import Path

from graphify.extractors.pascal import _extract_pascal_regex, extract_pascal

REPO_ROOT = Path(__file__).resolve().parents[3]


def test_tree_sitter_pascal_not_declared_or_installed():
    pyproject = (REPO_ROOT / "engine" / "pyproject.toml").read_text(encoding="utf-8")
    assert "tree-sitter-pascal" not in pyproject
    assert importlib.util.find_spec("tree_sitter_pascal") is None


def test_pascal_extractor_falls_back_to_regex_cleanly(tmp_path: Path):
    pas = tmp_path / "Orders.pas"
    pas.write_text(
        """unit Orders;

interface

uses
  SysUtils, Classes;

type
  TBaseOrder = class(TObject)
  public
    procedure Validate;
  end;

  TOrderService = class(TBaseOrder)
  public
    function ProcessOrder(const Id: Integer): Boolean;
  end;

implementation

procedure TBaseOrder.Validate;
begin
  { validate invariants }
end;

function TOrderService.ProcessOrder(const Id: Integer): Boolean;
begin
  Validate;
  Result := True;
end;

end.
""",
        encoding="utf-8",
    )

    result = extract_pascal(pas)
    regex_result = _extract_pascal_regex(pas)

    assert result == regex_result
    assert "error" not in result

    labels = {n["label"] for n in result["nodes"]}
    assert "Orders.pas" in labels
    assert "Orders" in labels
    assert "TBaseOrder" in labels
    assert "TOrderService" in labels
    assert "Validate()" in labels
    assert "ProcessOrder()" in labels

    relations = {(e["relation"], e.get("context")) for e in result["edges"]}
    assert ("imports", "import") in relations
    assert ("inherits", None) in relations
    assert ("method", None) in relations
    assert ("calls", "call") in relations

    by_id = {n["id"]: n["label"] for n in result["nodes"]}
    inherits_pairs = [
        (by_id.get(e["source"]), by_id.get(e["target"]))
        for e in result["edges"]
        if e["relation"] == "inherits"
    ]
    assert ("TOrderService", "TBaseOrder") in inherits_pairs

    call_pairs = [
        (by_id.get(e["source"]), by_id.get(e["target"]))
        for e in result["edges"]
        if e["relation"] == "calls"
    ]
    assert ("ProcessOrder()", "Validate()") in call_pairs
