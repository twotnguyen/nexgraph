"""Lời gọi GitHub CLI duy nhất của engine: chỉ đọc (`pr list|view|diff`, `repo view`), có timeout.

Test thay `run_gh` bằng hàm giả (monkeypatch `nexgraph_engine.analysis.prs.gh.run_gh`), nên mọi nơi gọi qua `gh.run_gh(...)`.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path

from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.subprocesses import run_captured

TIMEOUT = 30.0
# App đóng gói trên macOS chạy với PATH tối giản (/usr/bin:/bin) nên không thấy gh của Homebrew/bộ cài.
EXTRA_DIRS: tuple[str, ...] = (
    ("/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin") if os.name != "nt"
    else (os.path.join(os.environ.get("PROGRAMFILES", r"C:\Program Files"), "GitHub CLI"),))
_SECRETS = [
    (re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})"), "***"),
    (re.compile(r"(://)[^/\s@]+@"), r"\1***@"),
]
MAX_PR_NUMBER = 1_000_000_000
_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_BRANCH_RE = re.compile(r"^[A-Za-z0-9._/-]{1,200}$")

_HTTP = {"gh_missing": 409, "gh_auth": 409, "not_github": 409, "gh_timeout": 504, "gh_failed": 502, "pr_not_found": 404}
_MESSAGES = {
    "gh_missing": "Chưa cài GitHub CLI (gh)",
    "gh_auth": "GitHub CLI chưa đăng nhập. Chạy: gh auth login",
    "not_github": "Dự án không có remote GitHub",
    "gh_timeout": "GitHub CLI không phản hồi kịp",
    "gh_failed": "GitHub CLI báo lỗi",
    "pr_not_found": "Không tìm thấy pull request",
}


def redact(text: str) -> str:
    """Che token GitHub và user:pass trong URL trước khi đưa stderr của gh lên UI/MCP."""
    for pattern, repl in _SECRETS:
        text = pattern.sub(repl, text)
    return text


def find_gh() -> str | None:
    return shutil.which("gh", path=os.pathsep.join([os.environ.get("PATH", ""), *EXTRA_DIRS]))


class GhError(Exception):
    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(_MESSAGES[code] + (f": {redact(detail)}" if detail else ""))
        self.code = code

    def api_error(self, *, for_model: bool = False) -> ApiError:
        # stderr của gh có thể chứa tên tệp riêng hoặc nội dung từ dự án.
        return ApiError(_HTTP[self.code], self.code, _MESSAGES[self.code] if for_model else str(self))


def _classify_failure(stderr: str) -> str:
    s = stderr.lower()
    if "gh auth login" in s or "not logged" in s or "authentication" in s or "http 401" in s:
        return "gh_auth"
    if "no git remote" in s or "none of the git remotes" in s or "not a git repository" in s:
        return "not_github"
    if "could not resolve to a pullrequest" in s or "no pull requests found" in s:
        return "pr_not_found"
    return "gh_failed"


def run_gh(root: Path, args: list[str], timeout: float = TIMEOUT) -> str:
    """Chạy `gh <args>` trong thư mục dự án; trả stdout, ném GhError có mã rõ ràng."""
    exe = find_gh()
    if exe is None:
        raise GhError("gh_missing")
    try:
        out = run_captured([exe, *args], cwd=Path(root), timeout=timeout)
    except FileNotFoundError:
        raise GhError("gh_missing") from None
    except subprocess.TimeoutExpired:
        raise GhError("gh_timeout") from None
    except (OSError, subprocess.SubprocessError) as exc:
        raise GhError("gh_failed", type(exc).__name__) from None
    if out.returncode != 0:
        stderr = out.stderr.decode("utf-8", "replace")
        raise GhError(_classify_failure(stderr), stderr.strip().splitlines()[-1][:200] if stderr.strip() else "")
    return out.stdout.decode("utf-8", "replace")


def pr_number(value: object) -> int:
    """Số PR là số nguyên dương; chặn trước khi đưa vào argv của gh."""
    if isinstance(value, bool):
        raise ValueError("Số pull request không hợp lệ")
    if isinstance(value, str):
        if not (value.isascii() and value.isdigit()) or len(value) > 10:  # trước int(): không nhận "+7", " 7", "7_0", "²"
            raise ValueError("Số pull request không hợp lệ")
        value = int(value)
    if not isinstance(value, int) or not 1 <= value <= MAX_PR_NUMBER:
        raise ValueError("Số pull request không hợp lệ")
    return value


def check_repo_syntax(repo: object) -> str | None:
    """Kiểm cú pháp `owner/name` (H-03): chặn `[HOST/]OWNER/REPO`, cờ `-*`, khoảng trắng trước khi gọi `gh`."""
    if repo is None or repo == "":
        return None
    if not isinstance(repo, str) or repo.startswith("-") or not _REPO_RE.fullmatch(repo):
        raise ValueError("Tham số repo không hợp lệ; chỉ nhận dạng owner/repo khớp remote của dự án")
    return repo


def verify_repo(repo: object, expected: str | None) -> str | None:
    """Chỉ chấp nhận `repo` khớp chính xác remote GitHub của dự án đang mở (H-03)."""
    cleaned = check_repo_syntax(repo)
    if cleaned is None:
        return expected
    if not expected or cleaned.lower() != expected.lower():
        raise ValueError(
            f"Tham số repo ({cleaned}) không khớp remote của dự án đang mở ({expected or 'không xác định'})"
        )
    return expected


def branch_name(value: object) -> str | None:
    """Kiểm tên nhánh cơ sở `base` (H-03): chặn cờ `-*`, `..` và ký tự lạ."""
    if value is None or value == "":
        return None
    if (
        not isinstance(value, str)
        or value.startswith("-")
        or ".." in value
        or not _BRANCH_RE.fullmatch(value)
    ):
        raise ValueError("Tên nhánh base không hợp lệ")
    return value
