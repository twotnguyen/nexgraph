"""Run a subprocess with captured output and no access to the engine's stdin."""
from __future__ import annotations

import os
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path
from tempfile import TemporaryFile

# SEC-02 / H-01: biến nhạy cảm không bao giờ được kế thừa sang tiến trình git chạy trên kho người dùng.
_GIT_SENSITIVE_ENV = frozenset({"NEXGRAPH_TOKEN", "NEXGRAPH_MCP_KEY", "GH_TOKEN", "GITHUB_TOKEN"})


def safe_git_env(extra: dict[str, str] | None = None, *, base: Mapping[str, str] | None = None) -> dict[str, str]:
    """Biến môi trường an toàn cho git trên kho không tin cậy: bỏ token nhạy cảm và tắt optional locks."""
    source = os.environ if base is None else base
    if os.name == "nt":
        blocked_upper = {k.upper() for k in _GIT_SENSITIVE_ENV}
        env = {k: v for k, v in source.items() if k.upper() not in blocked_upper}
    else:
        env = {k: v for k, v in source.items() if k not in _GIT_SENSITIVE_ENV}
    env["GIT_OPTIONAL_LOCKS"] = "0"
    if extra:
        env.update(extra)
    return env


def safe_git_cmd(
    *args: str,
    git_bin: str = "git",
    cwd_flag: Path | None = None,
    config: tuple[str, ...] = (),
    no_optional_locks: bool = True,
    no_textconv: bool | None = None,
) -> list[str]:
    """Dựng lệnh git an toàn (SEC-02/H-01): luôn ép `-c core.fsmonitor= -c core.hooksPath=/dev/null`,
    và tự chèn `--no-textconv` cho lệnh `diff`/`show` để chặn filter textconv từ `.git/config` kho lạ."""
    cmd: list[str] = [git_bin]
    if cwd_flag is not None:
        cmd.extend(["-C", str(cwd_flag)])
    if no_optional_locks:
        cmd.append("--no-optional-locks")
    cmd.extend(["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null"])
    for item in config:
        cmd.extend(["-c", item])
    arg_list = list(args)
    subcmd = arg_list[0] if arg_list else ""
    want_no_textconv = (subcmd in ("diff", "show")) if no_textconv is None else no_textconv
    if want_no_textconv and arg_list and "--no-textconv" not in arg_list:
        cmd.append(arg_list[0])
        cmd.append("--no-textconv")
        cmd.extend(arg_list[1:])
    else:
        cmd.extend(arg_list)
    return cmd


def run_captured(
    argv: list[str],
    *,
    cwd: Path,
    timeout: float,
    env: dict[str, str] | None = None,
    input_bytes: bytes | None = None,
) -> subprocess.CompletedProcess[bytes]:
    if os.name != "nt":
        return subprocess.run(
            argv,
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL if input_bytes is None else None,
            input=input_bytes,
            capture_output=True,
            timeout=timeout,
        )

    # Git for Windows can spawn a child that keeps inherited handles open.
    # With pipes, subprocess.run() kills the wrapper on timeout and then waits
    # for EOF. File handles let that cleanup finish without waiting for the child.
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with TemporaryFile() as stdout, TemporaryFile() as stderr:
        if input_bytes is None:
            result = subprocess.run(
                argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                stdout=stdout, stderr=stderr, timeout=timeout,
                creationflags=creationflags,
            )
        else:
            with TemporaryFile() as stdin_f:
                stdin_f.write(input_bytes)
                stdin_f.seek(0)
                result = subprocess.run(
                    argv, cwd=cwd, env=env, stdin=stdin_f,
                    stdout=stdout, stderr=stderr, timeout=timeout,
                    creationflags=creationflags,
                )
        stdout.seek(0)
        stderr.seek(0)
        return subprocess.CompletedProcess(result.args, result.returncode, stdout.read(), stderr.read())


def _open_failure_means_alive(error: int) -> bool:
    """OpenProcess thất bại: chỉ ERROR_INVALID_PARAMETER (87) nghĩa là không có tiến trình này.

    Lỗi khác (từ chối truy cập, thiếu tài nguyên…) là không chắc, nên coi là còn sống.
    """
    return error != 87


def pid_alive(pid: int) -> bool:
    """Tiến trình `pid` còn sống không, mà không gửi tín hiệu nào tới nó.

    Không dùng `os.kill(pid, 0)` trên Windows: ở đó mọi tín hiệu ngoài CTRL_* là TerminateProcess. Không chắc
    (không đọc được mã thoát) thì coi là còn sống, vì người gọi dùng kết quả để quyết định có xoá dữ liệu không.
    """
    if pid <= 0:
        return False
    if sys.platform != "win32":
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True  # tiến trình của người dùng khác
        except OSError:
            return False
        return True

    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    kernel32.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return _open_failure_means_alive(ctypes.get_last_error())
    try:
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return True
        return code.value == 259  # STILL_ACTIVE
    finally:
        kernel32.CloseHandle(handle)
