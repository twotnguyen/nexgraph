"""Trích xuất ORM Python bằng `ast`: SQLAlchemy (v1/v2), Django models, và Alembic migrations."""
from __future__ import annotations

import ast

from nexgraph_engine.indexing.db.models import (
    DbSchemaExtraction,
    ParsedColumn,
    ParsedForeignKey,
    ParsedIndex,
    ParsedTable,
    camel_to_snake,
    make_full_name,
    normalize_action,
    split_schema_table,
)


def _str_const(node: ast.AST | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _bool_const(node: ast.AST | None) -> bool | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, bool):
        return node.value
    return None


def _call_name(node: ast.AST) -> str:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return ""


def _kwarg(call: ast.Call, name: str) -> ast.AST | None:
    for kw in call.keywords:
        if kw.arg == name:
            return kw.value
    return None


def _expr_repr(node: ast.AST | None) -> str:
    if node is None:
        return "unknown"
    try:
        return ast.unparse(node)
    except Exception:  # noqa: BLE001
        return "unknown"


def _parse_sa_fk_call(call: ast.Call) -> tuple[str, str | None, str, str] | None:
    if _call_name(call.func) != "ForeignKey" or not call.args:
        return None
    target_str = _str_const(call.args[0])
    if not target_str:
        return None
    parts = target_str.split(".")
    if len(parts) >= 3:
        target_tbl = make_full_name(parts[0], parts[1])
        target_col: str | None = parts[2]
    elif len(parts) == 2:
        target_tbl = make_full_name("public", parts[0])
        target_col = parts[1]
    else:
        target_tbl = make_full_name("public", parts[0])
        target_col = None
    on_del = _str_const(_kwarg(call, "ondelete")) or ""
    on_upd = _str_const(_kwarg(call, "onupdate")) or ""
    return target_tbl, target_col, on_del, on_upd


_SA_PY_TYPE_MAP = {
    "int": "integer",
    "str": "varchar",
    "float": "float",
    "bool": "boolean",
    "bytes": "bytea",
    "decimal": "numeric",
    "uuid": "uuid",
    "datetime": "timestamptz",
    "date": "date",
    "time": "time",
    "dict": "jsonb",
    "list": "jsonb",
    "any": "jsonb",
}


def _infer_sa_mapped_type(ann_str: str) -> tuple[str | None, bool]:
    """Suy ra `(sql_type, is_nullable)` từ chú thích kiểu SQLAlchemy 2.0 `Mapped[Optional[int]]` / `Mapped[str | None]`."""
    s = ann_str.strip()
    if not s.startswith("Mapped[") or not s.endswith("]"):
        return None, False
    inner = s[len("Mapped["):-1].strip()
    is_nullable = False
    if inner.startswith("Optional[") and inner.endswith("]"):
        is_nullable = True
        inner = inner[len("Optional["):-1].strip()
    elif "| None" in inner or "None |" in inner:
        is_nullable = True
        parts = [p.strip() for p in inner.split("|") if p.strip() != "None"]
        inner = parts[0] if parts else inner
    # Bỏ gói `list[...]` / `dict[...]` giữ tên cơ sở
    base = inner.split("[", 1)[0].rsplit(".", 1)[-1].strip().lower()
    return _SA_PY_TYPE_MAP.get(base, base or "unknown"), is_nullable


def _parse_sa_column_call(
    col_name: str,
    call: ast.Call,
    table: ParsedTable,
    *,
    rel_path: str | None,
    out: DbSchemaExtraction,
    annotated_nullable: bool | None = None,
    annotated_type: str | None = None,
) -> None:
    dtype = "unknown"
    fk_info: tuple[str, str | None, str, str] | None = None
    actual_name = col_name
    for idx, arg in enumerate(call.args):
        if idx == 0 and isinstance(arg, ast.Constant) and isinstance(arg.value, str):
            actual_name = arg.value
            continue
        if isinstance(arg, ast.Call) and _call_name(arg.func) == "ForeignKey":
            fk_info = _parse_sa_fk_call(arg)
            continue
        if dtype == "unknown":
            if isinstance(arg, ast.Call):
                dtype = _call_name(arg.func).lower()
            elif isinstance(arg, (ast.Name, ast.Attribute)):
                dtype = _call_name(arg).lower()
    if dtype == "unknown" and annotated_type:
        dtype = annotated_type
    is_pk = bool(_bool_const(_kwarg(call, "primary_key")))
    is_unique = bool(_bool_const(_kwarg(call, "unique")))
    nullable_kw = _bool_const(_kwarg(call, "nullable"))
    if is_pk:
        is_nullable = False
    elif nullable_kw is not None:
        is_nullable = nullable_kw
    elif annotated_nullable is not None:
        is_nullable = annotated_nullable
    else:
        is_nullable = True
    def_node = _kwarg(call, "default") or _kwarg(call, "server_default")
    default_val = _expr_repr(def_node) if def_node is not None else None
    table.upsert_column(
        ParsedColumn(
            name=actual_name,
            data_type=dtype,
            is_pk=is_pk,
            is_fk=fk_info is not None,
            is_unique=is_unique,
            is_nullable=is_nullable,
            default_value=default_val,
        )
    )
    if bool(_bool_const(_kwarg(call, "index"))):
        table.indexes.append(ParsedIndex(name=f"idx_{table.name}_{actual_name}", columns=[actual_name], is_unique=is_unique))
    if fk_info is not None:
        target_tbl, target_col, on_del, on_upd = fk_info
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=table.full_name,
                source_column=actual_name,
                target_table=target_tbl,
                target_column=target_col,
                on_delete=normalize_action(on_del),
                on_update=normalize_action(on_upd),
                file=rel_path,
                line=getattr(call, "lineno", None),
                source="orm",
            )
        )


def _extract_sa_table_args(node: ast.AST, table: ParsedTable, rel_path: str | None, out: DbSchemaExtraction) -> None:
    items = node.elts if isinstance(node, (ast.Tuple, ast.List)) else [node]
    for item in items:
        if isinstance(item, ast.Dict):
            for k, v in zip(item.keys, item.values, strict=False):
                if _str_const(k) == "schema" and _str_const(v):
                    table.schema = _str_const(v) or table.schema
        elif isinstance(item, ast.Call):
            fn = _call_name(item.func)
            if fn == "Index" and len(item.args) >= 2:
                idx_name = _str_const(item.args[0])
                cols = [_str_const(a) for a in item.args[1:] if _str_const(a)]
                if idx_name and cols:
                    table.indexes.append(
                        ParsedIndex(name=idx_name, columns=[c for c in cols if c], is_unique=bool(_bool_const(_kwarg(item, "unique"))))
                    )
            elif fn == "UniqueConstraint":
                cols = [_str_const(a) for a in item.args if _str_const(a)]
                cname = _str_const(_kwarg(item, "name")) or f"uq_{table.name}_{'_'.join(c for c in cols if c)}"
                if cols:
                    table.indexes.append(ParsedIndex(name=cname, columns=[c for c in cols if c], is_unique=True))
            elif fn == "ForeignKeyConstraint" and len(item.args) >= 2:
                src_list = [s for a in getattr(item.args[0], "elts", []) if (s := _str_const(a))]
                dst_list = [s for a in getattr(item.args[1], "elts", []) if (s := _str_const(a))]
                on_del = _str_const(_kwarg(item, "ondelete")) or ""
                on_upd = _str_const(_kwarg(item, "onupdate")) or ""
                fk_cname = _str_const(_kwarg(item, "name"))
                for i, src_col in enumerate(src_list):
                    if i >= len(dst_list):
                        break
                    parts = dst_list[i].split(".")
                    dst_tbl = make_full_name(parts[0], parts[1]) if len(parts) >= 3 else make_full_name(table.schema, parts[0])
                    dst_col: str | None = parts[-1] if len(parts) >= 2 else None
                    col_obj = table.get_column(src_col)
                    if col_obj is not None:
                        col_obj.is_fk = True
                    out.foreign_keys.append(
                        ParsedForeignKey(
                            source_table=table.full_name,
                            source_column=src_col,
                            target_table=dst_tbl,
                            target_column=dst_col,
                            constraint_name=fk_cname,
                            on_delete=normalize_action(on_del),
                            on_update=normalize_action(on_upd),
                            file=rel_path,
                            line=getattr(item, "lineno", None),
                            source="orm",
                        )
                    )


def _extract_sqlalchemy_class(cls: ast.ClassDef, rel_path: str | None, out: DbSchemaExtraction) -> bool:
    table_name: str | None = None
    table_args_node: ast.AST | None = None
    for stmt in cls.body:
        if isinstance(stmt, ast.Assign):
            for t in stmt.targets:
                if isinstance(t, ast.Name) and t.id == "__tablename__":
                    table_name = _str_const(stmt.value)
                elif isinstance(t, ast.Name) and t.id == "__table_args__":
                    table_args_node = stmt.value
    if not table_name:
        return False
    table = ParsedTable(
        schema="public",
        name=table_name,
        kind="table",
        source="orm",
        file=rel_path,
        line_start=cls.lineno,
        line_end=getattr(cls, "end_lineno", cls.lineno),
        model_name=cls.name,
    )
    # Quét schema trong `__table_args__` trước để các FK cột mang đúng schema, rồi mới chạy constraints sau khi có cột.
    if table_args_node is not None:
        items = table_args_node.elts if isinstance(table_args_node, (ast.Tuple, ast.List)) else [table_args_node]
        for item in items:
            if isinstance(item, ast.Dict):
                for k, v in zip(item.keys, item.values, strict=False):
                    if _str_const(k) == "schema" and _str_const(v):
                        table.schema = _str_const(v) or table.schema
    for stmt in cls.body:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            if isinstance(stmt.value, ast.Call) and _call_name(stmt.value.func) in ("Column", "mapped_column"):
                _parse_sa_column_call(stmt.targets[0].id, stmt.value, table, rel_path=rel_path, out=out)
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            ann_str = _expr_repr(stmt.annotation)
            mapped_type, mapped_nullable = _infer_sa_mapped_type(ann_str)
            ann_nullable = mapped_nullable or "Optional[" in ann_str or "| None" in ann_str or "None |" in ann_str
            if isinstance(stmt.value, ast.Call) and _call_name(stmt.value.func) in ("Column", "mapped_column"):
                _parse_sa_column_call(
                    stmt.target.id,
                    stmt.value,
                    table,
                    rel_path=rel_path,
                    out=out,
                    annotated_nullable=ann_nullable,
                    annotated_type=mapped_type,
                )
            elif stmt.value is None and mapped_type is not None and mapped_type not in ("list", "set"):
                # Cột SQLAlchemy 2.0 thuần chú thích kiểu (`name: Mapped[str]`) không gọi `mapped_column(...)`.
                table.upsert_column(
                    ParsedColumn(
                        name=stmt.target.id,
                        data_type=mapped_type,
                        is_nullable=ann_nullable,
                    )
                )
    if table_args_node is not None:
        _extract_sa_table_args(table_args_node, table, rel_path, out)
    out.add_table(table)
    return True


_DJANGO_TYPE_MAP = {
    "AutoField": "serial", "BigAutoField": "bigserial", "UUIDField": "uuid",
    "CharField": "varchar", "TextField": "text", "EmailField": "varchar", "SlugField": "varchar",
    "URLField": "varchar", "IntegerField": "integer", "BigIntegerField": "bigint",
    "SmallIntegerField": "smallint", "PositiveIntegerField": "integer", "FloatField": "float",
    "DecimalField": "numeric", "BooleanField": "boolean", "DateField": "date",
    "DateTimeField": "timestamptz", "TimeField": "time", "JSONField": "jsonb",
    "BinaryField": "bytea", "FileField": "varchar", "ImageField": "varchar",
}


def _is_django_model(cls: ast.ClassDef, abstract_bases: set[str] | None = None) -> bool:
    known_bases = {"Model"} | (abstract_bases or set())
    for base in cls.bases:
        bname = _call_name(base)
        if bname in known_bases:
            return True
    # Nếu lớp kế thừa từ một `*Model` (vd `BaseModel`, `TimestampedModel`) và có khai báo field Django bên trong
    if any(_call_name(b).endswith("Model") for b in cls.bases):
        for stmt in cls.body:
            if (
                isinstance(stmt, ast.Assign)
                and isinstance(stmt.value, ast.Call)
                and _call_name(stmt.value.func)
                in (*_DJANGO_TYPE_MAP, "ForeignKey", "OneToOneField", "ManyToManyField")
            ):
                return True
    return False


def _parse_django_meta(cls: ast.ClassDef, default_table: str) -> tuple[bool, str, list[ParsedIndex]]:
    """Trả `(is_abstract, table_name, meta_indexes)` từ lớp `Meta` bên trong Django model."""
    table_name = default_table
    meta_indexes: list[ParsedIndex] = []
    for stmt in cls.body:
        if not (isinstance(stmt, ast.ClassDef) and stmt.name == "Meta"):
            continue
        for mstmt in stmt.body:
            if not (isinstance(mstmt, ast.Assign) and len(mstmt.targets) == 1 and isinstance(mstmt.targets[0], ast.Name)):
                continue
            key = mstmt.targets[0].id
            if key == "abstract" and _bool_const(mstmt.value) is True:
                return True, table_name, []
            if key == "db_table" and (db_t := _str_const(mstmt.value)):
                table_name = db_t
            if key == "indexes" and isinstance(mstmt.value, (ast.List, ast.Tuple)):
                for elt in mstmt.value.elts:
                    if isinstance(elt, ast.Call) and _call_name(elt.func) == "Index":
                        f_kw = _kwarg(elt, "fields")
                        cols = [c.lstrip("-") for a in getattr(f_kw, "elts", []) if (c := _str_const(a))]
                        iname = _str_const(_kwarg(elt, "name")) or f"idx_{table_name}_{'_'.join(cols)}"
                        if cols:
                            meta_indexes.append(ParsedIndex(name=iname, columns=cols, is_unique=False))
    return False, table_name, meta_indexes


def _extract_django_class(
    cls: ast.ClassDef,
    rel_path: str | None,
    out: DbSchemaExtraction,
    pending_fks: list[tuple[str, str, str, str, int]],
    abstract_bases: set[str] | None = None,
) -> None:
    if not _is_django_model(cls, abstract_bases):
        return
    is_abstract, table_name, meta_indexes = _parse_django_meta(cls, camel_to_snake(cls.name))
    if is_abstract:
        if abstract_bases is not None:
            abstract_bases.add(cls.name)
        return

    table = ParsedTable(
        schema="public",
        name=table_name,
        kind="table",
        source="orm",
        file=rel_path,
        line_start=cls.lineno,
        line_end=getattr(cls, "end_lineno", cls.lineno),
        model_name=cls.name,
        indexes=meta_indexes,
    )
    has_pk = False
    for stmt in cls.body:
        if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name)):
            continue
        if not isinstance(stmt.value, ast.Call):
            continue
        fname = stmt.targets[0].id
        call = stmt.value
        field_cls = _call_name(call.func)
        if field_cls in ("ForeignKey", "OneToOneField"):
            to_kw = _kwarg(call, "to")
            target_ref = (
                (_str_const(call.args[0]) or _call_name(call.args[0])) if call.args
                else ((_str_const(to_kw) or _call_name(to_kw)) if to_kw else "")
            ).rsplit(".", 1)[-1]
            on_del_node = _kwarg(call, "on_delete")
            on_del = _call_name(on_del_node) if on_del_node is not None else ""
            col_name = _str_const(_kwarg(call, "db_column")) or f"{fname}_id"
            is_pk = bool(_bool_const(_kwarg(call, "primary_key")))
            has_pk = has_pk or is_pk
            table.upsert_column(
                ParsedColumn(
                    name=col_name,
                    data_type="bigint",
                    is_pk=is_pk,
                    is_fk=True,
                    is_unique=field_cls == "OneToOneField" or bool(_bool_const(_kwarg(call, "unique"))),
                    is_nullable=bool(_bool_const(_kwarg(call, "null"))) and not is_pk,
                )
            )
            if target_ref:
                pending_fks.append((table.full_name, col_name, target_ref, on_del, call.lineno))
        elif field_cls in _DJANGO_TYPE_MAP:
            is_pk = bool(_bool_const(_kwarg(call, "primary_key")))
            has_pk = has_pk or is_pk
            is_uq = bool(_bool_const(_kwarg(call, "unique")))
            col_name = _str_const(_kwarg(call, "db_column")) or fname
            table.upsert_column(
                ParsedColumn(
                    name=col_name,
                    data_type=_DJANGO_TYPE_MAP[field_cls],
                    is_pk=is_pk,
                    is_unique=is_uq,
                    is_nullable=bool(_bool_const(_kwarg(call, "null"))) and not is_pk,
                )
            )
            if bool(_bool_const(_kwarg(call, "db_index"))):
                table.indexes.append(ParsedIndex(name=f"idx_{table_name}_{col_name}", columns=[col_name], is_unique=is_uq))

    if not has_pk:
        table.columns.insert(0, ParsedColumn(name="id", data_type="bigserial", is_pk=True, is_nullable=False, order=0))
        for i, col in enumerate(table.columns):
            col.order = i
    out.add_table(table)


def _alembic_create_table(node: ast.Call, rel_path: str | None, out: DbSchemaExtraction) -> None:
    tname = _str_const(node.args[0]) if node.args else None
    if not tname:
        return
    schema = _str_const(_kwarg(node, "schema")) or "public"
    table = ParsedTable(
        schema=schema,
        name=tname,
        kind="table",
        source="orm",
        file=rel_path,
        line_start=node.lineno,
        line_end=getattr(node, "end_lineno", node.lineno),
    )
    for arg in node.args[1:]:
        if not isinstance(arg, ast.Call):
            continue
        fn = _call_name(arg.func)
        if fn == "Column" and arg.args and (cname := _str_const(arg.args[0])):
            _parse_sa_column_call(cname, arg, table, rel_path=rel_path, out=out)
        elif fn == "PrimaryKeyConstraint":
            for a in arg.args:
                if (cname := _str_const(a)) and (col := table.get_column(cname)):
                    col.is_pk = True
                    col.is_nullable = False
        elif fn in ("UniqueConstraint", "ForeignKeyConstraint"):
            _extract_sa_table_args(arg, table, rel_path, out)
    out.add_table(table)


def _alembic_create_fk(node: ast.Call, rel_path: str | None, out: DbSchemaExtraction) -> None:
    if len(node.args) < 5:
        return
    cname, src_t, dst_t = _str_const(node.args[0]), _str_const(node.args[1]), _str_const(node.args[2])
    if not (src_t and dst_t):
        return
    src_cols = [s for a in getattr(node.args[3], "elts", []) if (s := _str_const(a))]
    dst_cols = [s for a in getattr(node.args[4], "elts", []) if (s := _str_const(a))]
    src_schema = _str_const(_kwarg(node, "source_schema")) or "public"
    dst_schema = _str_const(_kwarg(node, "referent_schema")) or "public"
    on_del = _str_const(_kwarg(node, "ondelete")) or ""
    on_upd = _str_const(_kwarg(node, "onupdate")) or ""
    for i, sc in enumerate(src_cols):
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=make_full_name(src_schema, src_t),
                source_column=sc,
                target_table=make_full_name(dst_schema, dst_t),
                target_column=dst_cols[i] if i < len(dst_cols) else None,
                constraint_name=cname,
                on_delete=normalize_action(on_del),
                on_update=normalize_action(on_upd),
                file=rel_path,
                line=node.lineno,
                source="orm",
            )
        )


def _extract_alembic_ops(tree: ast.AST, rel_path: str | None, out: DbSchemaExtraction) -> None:
    # Bỏ qua hàm `downgrade()` trong migration Alembic để không làm sống lại bảng/cột đã xoá.
    roots: list[ast.AST] = []
    if isinstance(tree, ast.Module):
        for stmt in tree.body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and stmt.name == "downgrade":
                continue
            roots.append(stmt)
    else:
        roots.append(tree)
    for root_node in roots:
        for node in ast.walk(root_node):
            if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)):
                continue
            if not (isinstance(node.func.value, ast.Name) and node.func.value.id == "op"):
                continue
            op_name = node.func.attr
            if op_name == "create_table":
                _alembic_create_table(node, rel_path, out)
            elif op_name == "add_column" and len(node.args) >= 2 and (tname := _str_const(node.args[0])):
                schema = _str_const(_kwarg(node, "schema")) or "public"
                table = out.find_table(make_full_name(schema, tname), schema)
                col_arg = node.args[1]
                if (
                    table is not None
                    and isinstance(col_arg, ast.Call)
                    and _call_name(col_arg.func) == "Column"
                    and col_arg.args
                    and (cname := _str_const(col_arg.args[0]))
                ):
                    _parse_sa_column_call(cname, col_arg, table, rel_path=rel_path, out=out)
            elif op_name == "create_foreign_key":
                _alembic_create_fk(node, rel_path, out)
            elif op_name == "create_index" and len(node.args) >= 3:
                iname, tname = _str_const(node.args[0]), _str_const(node.args[1])
                cols = [s for a in getattr(node.args[2], "elts", []) if (s := _str_const(a))]
                schema = _str_const(_kwarg(node, "schema")) or "public"
                if iname and tname and cols and (table := out.find_table(make_full_name(schema, tname), schema)):
                    table.indexes.append(
                        ParsedIndex(name=iname, columns=cols, is_unique=bool(_bool_const(_kwarg(node, "unique"))))
                    )


def extract_python_orm(text: str, rel_path: str | None, out: DbSchemaExtraction) -> None:
    if not any(k in text for k in ("__tablename__", "models.Model", "Model)", "op.create_table", "op.create_foreign_key", "Table(")):
        return
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return

    django_pending: list[tuple[str, str, str, str, int]] = []
    model_to_table: dict[str, ParsedTable] = {}
    abstract_bases: set[str] = set()
    for node in tree.body:
        if isinstance(node, ast.ClassDef):
            if _extract_sqlalchemy_class(node, rel_path, out):
                continue
            before = set(out.tables)
            _extract_django_class(node, rel_path, out, django_pending, abstract_bases)
            for k in set(out.tables) - before:
                model_to_table[node.name] = out.tables[k]
        elif isinstance(node, ast.Assign) and isinstance(node.value, ast.Call) and _call_name(node.value.func) == "Table":
            call = node.value
            if call.args and (tname := _str_const(call.args[0])):
                schema, bare = split_schema_table(tname, _str_const(_kwarg(call, "schema")) or "public")
                table = ParsedTable(
                    schema=schema,
                    name=bare,
                    kind="table",
                    source="orm",
                    file=rel_path,
                    line_start=call.lineno,
                    line_end=getattr(call, "end_lineno", call.lineno),
                )
                for arg in call.args[2:]:
                    if isinstance(arg, ast.Call) and _call_name(arg.func) == "Column" and arg.args and (cname := _str_const(arg.args[0])):
                        _parse_sa_column_call(cname, arg, table, rel_path=rel_path, out=out)
                out.add_table(table)

    for src_full, src_col, target_model, on_del, lineno in django_pending:
        target = model_to_table.get(target_model)
        target_full = (
            target.full_name
            if target is not None
            else (src_full if target_model == "self" else make_full_name("public", target_model))
        )
        out.foreign_keys.append(
            ParsedForeignKey(
                source_table=src_full,
                source_column=src_col,
                target_table=target_full,
                target_column=None,
                on_delete=normalize_action(on_del),
                file=rel_path,
                line=lineno,
                source="orm",
            )
        )

    if "op." in text:
        _extract_alembic_ops(tree, rel_path, out)


def resolve_python_foreign_keys(out: DbSchemaExtraction) -> None:
    """Pha 2 xuyên tệp cho Django/SQLAlchemy: nối `target_table` theo `model_name` (kể cả khi đặt `Meta.db_table`)."""
    by_model: dict[str, ParsedTable] = {}
    for tbl in out.tables.values():
        if tbl.model_name:
            by_model.setdefault(tbl.model_name.lower(), tbl)
            by_model.setdefault(camel_to_snake(tbl.model_name).lower(), tbl)
    for fk in out.foreign_keys:
        if fk.source != "orm":
            continue
        if out.find_table(fk.target_table) is not None:
            continue
        _, bare = fk.target_table.split(".", 1) if "." in fk.target_table else ("public", fk.target_table)
        hit = by_model.get(bare.lower()) or by_model.get(camel_to_snake(bare).lower())
        if hit is not None:
            fk.target_table = hit.full_name
