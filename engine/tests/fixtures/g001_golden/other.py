"""Fixture G001: hàm C trùng tên và một lời gọi qua tham số (đích động)."""


def C():
    return 42


def call_through_param(C):
    """Tham số trùng tên hàm C: lời gọi là đích động, không được chọn C theo trùng tên."""
    return C()


def use_dynamic():
    handler = C
    return call_through_param(handler)
