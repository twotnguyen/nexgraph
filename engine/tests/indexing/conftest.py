"""Fixture dùng chung cho bộ test lập chỉ mục tài liệu/media."""
import shutil
from pathlib import Path

import pytest

DOCS_FIXTURE = Path(__file__).parents[1] / "fixtures" / "docs_app"


@pytest.fixture
def docs_root(tmp_path):
    root = tmp_path / "Đồ án" / "docs app"
    shutil.copytree(DOCS_FIXTURE, root)
    return root
