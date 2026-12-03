"""Clone repo GitHub/GitLab vào `<data_dir>/clones/` (thay `graphify clone`, hàm gốc gọi sys.exit nên không dùng lại được)."""
from __future__ import annotations

import os
import re
import shutil
import stat
import subprocess
import threading
import time
from pathlib import Path
from tempfile import TemporaryFile

from nexgraph_engine.core.errors import UserMessageError

MAX_CLONE_DEPTH = 50
MAX_CLONE_BYTES = 2 * 1024 ** 3  # 2 GB: repo lớn hơn thì dừng, tránh lấp đầy đĩa
_SIZE_CHECK_SECONDS = 1.0
_REPO_URL = re.compile(r"https://(github\.com|gitlab\.com)/([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+)/?")


def parse_repo_url(url: str) -> str:
    """Tên repo của URL `https://github.com/<owner>/<repo>` hoặc `https://gitlab.com/<nhóm>/…/<repo>`; sai thì ValueError."""
    match = _REPO_URL.fullmatch(url.strip())
    if not match:
        raise ValueError("Chỉ nhận URL https://github.com/<chủ>/<repo> hoặc https://gitlab.com/<nhóm>/<repo>")
    host, path = match.groups()
    parts = path.split("/")
    if host == "github.com" and len(parts) != 2:
        raise ValueError("URL GitHub phải có dạng https://github.com/<chủ>/<repo>")
    if any(p.startswith(("-", ".")) for p in parts):
        raise ValueError("Tên chủ hoặc repo không hợp lệ")
    name = parts[-1].removesuffix(".git")
    if not name:
        raise ValueError("Thiếu tên repo")
    return name


def git_remote(url: str) -> str:
    """Địa chỉ đưa cho git; test thay bằng repo cục bộ để không gọi mạng."""
    return url


def _dir_bytes(path: Path) -> int:
    total = 0
    for base, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(base, name)).st_size
            except OSError:
                pass
    return total


def remove_tree(path: Path) -> None:
    """Xoá thư mục clone, kể cả tệp chỉ đọc (pack của git trên Windows) mà `rmtree(ignore_errors=True)` bỏ sót.
    Thử lại tới ~3 s: trên Windows tiến trình con của git vừa bị kill có thể còn giữ handle một lúc."""
    def onexc(func, target, _exc) -> None:
        try:
            os.chmod(target, stat.S_IWRITE)
            func(target)
        except OSError:
            pass
    for _ in range(15):
        if not path.exists():
            return
        shutil.rmtree(path, onexc=onexc)
        if path.exists():
            time.sleep(0.2)


# Câu cố định để renderer dịch được (`errorText.ts` knownErrors + strings.ts).
CLONE_NOT_FOUND = "Không tìm thấy kho mã: sai địa chỉ, hoặc kho riêng tư (NexGraph chỉ mở kho công khai)."
CLONE_NEEDS_AUTH = "Kho mã yêu cầu đăng nhập. NexGraph chỉ mở kho công khai."
CLONE_NETWORK = "Không kết nối được tới máy chủ kho mã. Kiểm tra kết nối mạng rồi thử lại."


def clone_failure_message(stderr: str, dest: str) -> str:
    """Câu cho người dùng từ stderr của `git clone`: lỗi hay gặp thành câu cố định, còn lại giữ dòng `fatal:`
    cuối (nguyên nhân thật) nhưng bỏ dòng `Cloning into` và đường dẫn thư mục dữ liệu trên máy."""
    low = stderr.lower()
    if "repository not found" in low or ("fatal: repository" in low and "not found" in low):
        return CLONE_NOT_FOUND
    if "could not read username" in low or "authentication failed" in low or "terminal prompts disabled" in low:
        return CLONE_NEEDS_AUTH
    if "could not resolve host" in low or "failed to connect" in low or "connection timed out" in low:
        return CLONE_NETWORK
    lines = [ln.strip() for ln in stderr.splitlines() if ln.strip() and not ln.startswith("Cloning into")]
    fatal = next((ln for ln in reversed(lines) if ln.lower().startswith(("fatal:", "error:"))), lines[-1] if lines else "")
    return f"git clone thất bại: {fatal.replace(dest, '<thư mục clone>')[:300]}".rstrip(": ")


def clone_repo(url: str, dest: Path, *, depth: int, cancel: threading.Event, max_bytes: int | None = None) -> None:
    """`git clone --depth` có thể huỷ, dừng khi `dest` vượt `max_bytes` (mặc định MAX_CLONE_BYTES); lỗi thì xoá `dest`."""
    limit = max_bytes or MAX_CLONE_BYTES
    too_big = UserMessageError(f"Repo vượt giới hạn {limit // 1024 ** 2} MB")
    git = shutil.which("git")
    if git is None:
        raise UserMessageError("Cần cài git để mở dự án từ URL")
    dest.parent.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}  # repo riêng tư không được treo chờ nhập mật khẩu
    # Tệp tạm thay pipe: Git for Windows có thể để tiến trình con giữ handle (xem subprocesses.run_captured).
    with TemporaryFile() as err:
        proc = subprocess.Popen([git, "clone", "--depth", str(depth), "--", git_remote(url), str(dest)],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err, env=env)
        try:
            next_check = time.monotonic() + _SIZE_CHECK_SECONDS
            while proc.poll() is None:
                if cancel.wait(0.2):
                    proc.kill()
                    proc.wait()
                    raise RuntimeError("Đã huỷ")
                if time.monotonic() >= next_check:
                    next_check = time.monotonic() + _SIZE_CHECK_SECONDS
                    if _dir_bytes(dest) > limit:
                        proc.kill()
                        proc.wait()
                        raise too_big
            if proc.returncode != 0:
                err.seek(0)
                detail = err.read().decode("utf-8", "replace").strip()[-1200:]
                raise UserMessageError(clone_failure_message(detail, str(dest)))
            if _dir_bytes(dest) > limit:  # clone xong trước lần đo đầu
                raise too_big
        except BaseException:
            remove_tree(dest)
            raise
