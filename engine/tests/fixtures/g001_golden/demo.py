"""Fixture G001: A -> B -> C (hai lần gọi) -> D; C trùng tên với other.C."""


def A():
    return B()


def B():
    first = C()
    second = C()
    return first + second


def C():
    return D()


def D():
    return 1
