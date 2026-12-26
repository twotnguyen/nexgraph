"""Kiểm thử lược đồ SQLite của NexGraph bằng dữ liệu mẫu và các ca vi phạm ràng buộc.

Chạy từ thư mục gốc:  python3 -I design/database/kiem_thu.py
Mỗi ca âm (vi phạm) phải bị từ chối và thông điệp lỗi phải chứa đúng chuỗi mong đợi, để chắc rằng
ràng buộc cần kiểm là ràng buộc đã chặn chứ không phải một ràng buộc khác.
Dữ liệu mẫu là app Flutter giả định `bookstore_app`.
"""
import hashlib
import os
import sqlite3
import sys
import uuid

DIR = os.path.dirname(os.path.abspath(__file__))
CHECK, UNIQUE, FK = "CHECK constraint failed", "UNIQUE constraint failed", "FOREIGN KEY constraint failed"

ket_qua = []  # (nhóm, tên, đạt, ghi chú)


def mo(ten_tep):
    con = sqlite3.connect(":memory:")
    con.isolation_level = None  # tự quản lý giao dịch
    # S6: chặn schema/trigger giả mạo đọc bảng hệ thống, bật TRƯỚC khi nạp SQL của dự án.
    con.execute("PRAGMA trusted_schema = OFF")
    con.execute("PRAGMA foreign_keys = ON")
    with open(os.path.join(DIR, ten_tep), encoding="utf-8") as f:
        con.executescript(f.read())
    return con


def chen(con, bang, **cot):
    ten = ", ".join(cot)
    cho = ", ".join("?" for _ in cot)
    return con.execute(f"INSERT INTO {bang} ({ten}) VALUES ({cho})", tuple(cot.values())).lastrowid


def am(nhom, ten, con, sql, tham_so=(), mong_doi=""):
    """Ca âm: câu lệnh phải bị từ chối với thông điệp chứa `mong_doi`; CSDL phải giữ nguyên."""
    con.execute("SAVEPOINT ca_am")
    try:
        con.execute(sql, tham_so)
    except sqlite3.IntegrityError as e:
        dat = mong_doi in str(e)
        ket_qua.append((nhom, ten, dat, "" if dat else f"lỗi khác: {e}"))
    else:
        ket_qua.append((nhom, ten, False, "câu lệnh KHÔNG bị từ chối"))
    finally:
        con.execute("ROLLBACK TO ca_am")
        con.execute("RELEASE ca_am")


def duong(nhom, ten, dieu_kien, ghi_chu=""):
    """Ca dương: điều kiện đúng."""
    ket_qua.append((nhom, ten, bool(dieu_kien), ghi_chu))


def duong_chay(nhom, ten, con, sql, tham_so=()):
    """Ca dương: câu lệnh hợp lệ phải chạy được (rồi hoàn tác)."""
    con.execute("SAVEPOINT ca_duong")
    try:
        con.execute(sql, tham_so)
        ket_qua.append((nhom, ten, True, ""))
    except sqlite3.Error as e:
        ket_qua.append((nhom, ten, False, str(e)))
    finally:
        con.execute("ROLLBACK TO ca_duong")
        con.execute("RELEASE ca_duong")


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


# ---------------------------------------------------------------- CSDL đồ thị
def kiem_thu_do_thi():
    G = "Đồ thị"
    con = mo("graph.sql")
    ma_da = str(uuid.uuid4())
    chen(con, "du_an", ma_du_an=ma_da, ten="bookstore_app", co_git=1, phien_ban_schema=1, tao_luc=1000)
    lan = chen(con, "lan_lap_chi_muc", ma_du_an=ma_da, loai="day_du", trang_thai="hoan_tat",
               bat_dau_luc=1000, ket_thuc_luc=2000, so_tep_xu_ly=4, so_tep_tong=4, commit_sha="a" * 40)

    def tep(duong_dan, kiem_thu=0):
        return chen(con, "tep", duong_dan_tuong_doi=duong_dan, ngon_ngu="dart", kich_thuoc=1200, mtime=1500,
                    ma_bam=sha(duong_dan), la_kiem_thu=kiem_thu, ma_lan=lan)

    t_main = tep("lib/main.dart")
    t_login = tep("lib/screens/login_screen.dart")
    t_home = tep("lib/screens/home_screen.dart")
    t_test = tep("test/login_test.dart", 1)

    def nut(id_nut, loai, nhan, ten, tep_id=None, bd=None, kt=None, kiem_thu=0, khoi=None):
        return chen(con, "nut", id_nut=id_nut, loai_nut=loai, nhan=nhan, ten_day_du=ten, dong_bat_dau=bd,
                    dong_ket_thuc=kt, la_kiem_thu=kiem_thu, nguon_goc="ast", ma_tep=tep_id, ma_khoi=khoi)

    khoi_goc = chen(con, "khoi_kien_truc", ten="Xác thực", do_gan_ket=0.8, mo_ta="Đăng nhập", nguon_mo_ta="mau")
    khoi_con = chen(con, "khoi_kien_truc", ten="Màn hình đăng nhập", ma_khoi_cha=khoi_goc)

    n_repo = nut("#repository", "repository", "bookstore_app", "bookstore_app")
    n_dir = nut("lib/screens#directory", "directory", "screens", "lib/screens")
    n_f_login = nut("lib/screens/login_screen.dart#file", "file", "login_screen.dart", "login_screen.dart", t_login)
    n_login = nut("lib/screens/login_screen.dart::LoginScreen#widget", "widget", "LoginScreen", "LoginScreen",
                  t_login, 10, 60, khoi=khoi_con)
    n_build = nut("lib/screens/login_screen.dart::LoginScreen.build#method", "method", "build",
                  "LoginScreen.build", t_login, 20, 58, khoi=khoi_con)
    n_home = nut("lib/screens/home_screen.dart::HomeScreen#screen", "screen", "HomeScreen", "HomeScreen",
                 t_home, 5, 40)
    n_auth = nut("lib/main.dart::AuthService#class", "class", "AuthService", "AuthService", t_main, 3, 30)
    n_test = nut("test/login_test.dart::loginTest#test", "test", "loginTest", "loginTest", t_test, 1, 15, 1)

    def canh(nguon, dich, loai, dong=None, cot=None, muc="EXTRACTED", diem=1.0):
        return chen(con, "canh", ma_nut_nguon=nguon, ma_nut_dich=dich, loai_canh=loai, muc_tin_cay=muc,
                    diem_tin_cay=diem, nguon_goc="ast", dong_bang_chung=dong, cot_bang_chung=cot)

    canh(n_dir, n_f_login, "CONTAINS")
    canh(n_f_login, n_login, "DEFINES")
    canh(n_build, n_auth, "CALLS", 30, 8)
    canh(n_build, n_auth, "CALLS", 30, 40)           # cùng dòng, khác cột: phải được phép (cot_bang_chung)
    canh(n_login, n_home, "NAVIGATES_TO", 44, 12)
    canh(n_login, n_test, "TESTED_BY", 10, 0, "INFERRED", 0.7)
    chen(con, "tham_chieu_chua_phan_giai", ma_nut_nguon=n_build, ten_tham_chieu="Navigator.push",
         loai_tham_chieu="NAVIGATES_TO", dong=50, cot=8, trang_thai="that_bai")

    # --- Ca dương
    duong(G, "Dữ liệu mẫu nạp được (8 nút, 6 cạnh)",
          con.execute("select count(*) from nut").fetchone()[0] == 8
          and con.execute("select count(*) from canh").fetchone()[0] == 6)
    duong(G, "Hai lời gọi cùng dòng khác cột tồn tại song song (đa cạnh)",
          con.execute("select count(*) from canh where ma_nut_nguon=? and ma_nut_dich=?", (n_build, n_auth)).fetchone()[0] == 2)
    duong(G, "v_khoi_cap: khối gốc cấp 0, khối con cấp 1",
          dict(con.execute("select ma_khoi, cap from v_khoi_cap").fetchall()) == {khoi_goc: 0, khoi_con: 1})
    duong(G, "v_canh_bang_chung suy ra tệp bằng chứng từ nút nguồn",
          con.execute("select tep_bang_chung from v_canh_bang_chung where loai_canh='NAVIGATES_TO'").fetchone()[0]
          == "lib/screens/login_screen.dart")
    duong_chay(G, "Chỉ mục biểu thức tra tham chiếu theo đuôi tên",
               con, "select 1 from tham_chieu_chua_phan_giai where trang_thai='that_bai' and "
                    "substr(ten_tham_chieu, length(rtrim(ten_tham_chieu, replace(ten_tham_chieu,'.','')))+1)='push'")
    plan = " ".join(r[3] for r in con.execute(
        "explain query plan select 1 from tham_chieu_chua_phan_giai where trang_thai='that_bai' and "
        "substr(ten_tham_chieu, length(rtrim(ten_tham_chieu, replace(ten_tham_chieu,'.','')))+1)='push'"))
    duong(G, "Truy vấn đuôi tên dùng idx_tc_duoi_ten", "idx_tc_duoi_ten" in plan, plan)

    # FTS5 contentless + xóa theo trigger
    con.execute("insert into nut_fts(rowid, nhan, ten_day_du, chu_ky, tai_lieu, tu_khoa) values (?,?,?,?,?,?)",
                (n_login, "LoginScreen", "LoginScreen", "", "", "login screen"))
    duong(G, "FTS5 tìm được 'login'",
          con.execute("select rowid from nut_fts where nut_fts match 'login'").fetchall() == [(n_login,)])
    con.execute("savepoint s")
    con.execute("delete from tep where ma_tep=?", (t_login,))
    duong(G, "Xóa TEP xóa dây chuyền NUT, CANH, THAM_CHIEU và dòng FTS5",
          con.execute("select count(*) from nut where ma_tep=?", (t_login,)).fetchone()[0] == 0
          and con.execute("select count(*) from canh where ma_nut_nguon in (?,?,?)", (n_f_login, n_login, n_build)).fetchone()[0] == 0
          and con.execute("select count(*) from tham_chieu_chua_phan_giai").fetchone()[0] == 0
          and con.execute("select count(*) from nut_fts where nut_fts match 'login'").fetchone()[0] == 0)
    con.execute("rollback to s"); con.execute("release s")
    con.execute("savepoint s")
    con.execute("delete from khoi_kien_truc where ma_khoi=?", (khoi_con,))
    duong(G, "Xóa khối đặt ma_khoi của nút về NULL",
          con.execute("select count(*) from nut where ma_khoi is not null").fetchone()[0] == 0)
    con.execute("rollback to s"); con.execute("release s")

    # --- Ca âm theo từng RB
    am(G, "RB1 co_git = 2", con, "update du_an set co_git=2", (), CHECK)
    am(G, "RB1 phien_ban_schema = 0", con, "update du_an set phien_ban_schema=0", (), CHECK)
    am(G, "RB23 dự án thứ hai", con, "insert into du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) values (?, 'x', 0, 1, 1)", (str(uuid.uuid4()),), "RB23")
    L = lambda **kw: dict(ma_du_an=ma_da, loai="day_du", trang_thai="hoan_tat", bat_dau_luc=1, ket_thuc_luc=2,
                          so_tep_xu_ly=1, so_tep_tong=1, **kw)
    def lan_sql(**doi):
        d = L(); d.update(doi)
        return ("insert into lan_lap_chi_muc (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))
    for ten, doi, mong in [
        ("RB2 loai không hợp lệ", dict(loai="x"), CHECK),
        ("RB2 trang_thai không hợp lệ", dict(trang_thai="x"), CHECK),
        ("RB9 so_tep_xu_ly > so_tep_tong", dict(so_tep_xu_ly=5), CHECK),
        ("RB9 ket_thuc_luc < bat_dau_luc", dict(ket_thuc_luc=0), CHECK),
        ("RB9 hoàn tất nhưng chưa có ket_thuc_luc", dict(ket_thuc_luc=None), CHECK),
        ("RB9 đang chạy nhưng có ket_thuc_luc", dict(trang_thai="cho"), CHECK),
        ("RB9 trạng thái lỗi thiếu thong_bao_loi", dict(trang_thai="loi"), CHECK),
        ("RB9 có thong_bao_loi khi không lỗi", dict(thong_bao_loi="x"), CHECK),
        ("RB21 ma_du_an không tồn tại", dict(ma_du_an=str(uuid.uuid4())), FK),
    ]:
        s, p = lan_sql(**doi); am(G, ten, con, s, p, mong)
    chen(con, "lan_lap_chi_muc", ma_du_an=ma_da, loai="tang_dan", trang_thai="cau_truc", bat_dau_luc=3, so_tep_tong=2)
    s, p = lan_sql(trang_thai="phan_giai", ket_thuc_luc=None)
    am(G, "RB19 lần lập chỉ mục đang chạy thứ hai", con, s, p, UNIQUE)

    def tep_sql(**doi):
        d = dict(duong_dan_tuong_doi="lib/new.dart", ngon_ngu="dart", kich_thuoc=1, mtime=1, ma_bam=sha("n"), ma_lan=lan)
        d.update(doi)
        return ("insert into tep (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))
    for ten, doi, mong in [
        ("RB3 kich_thuoc âm", dict(kich_thuoc=-1), CHECK),
        ("RB3 ma_bam ngắn", dict(ma_bam="abc"), CHECK),
        ("RB3 ma_bam có chữ hoa", dict(ma_bam="A" * 64), CHECK),
        ("RB3 đường dẫn bắt đầu bằng /", dict(duong_dan_tuong_doi="/lib/a.dart"), CHECK),
        ("RB3 đường dẫn chứa \\", dict(duong_dan_tuong_doi="lib\\a.dart"), CHECK),
        ("RB14 đường dẫn trùng", dict(duong_dan_tuong_doi="lib/main.dart"), UNIQUE),
        ("RB21 ma_lan không tồn tại", dict(ma_lan=999), FK),
    ]:
        s, p = tep_sql(**doi); am(G, ten, con, s, p, mong)
    am(G, "RB4 loai lỗi không hợp lệ", con, "insert into loi_phan_tich(ma_tep, loai) values (?, 'x')", (t_main,), CHECK)
    chen(con, "loi_phan_tich", ma_tep=t_main, loai="parse_partial", chi_tiet="10-12")
    am(G, "RB17 lỗi trùng (ma_tep, loai)", con, "insert into loi_phan_tich(ma_tep, loai) values (?, 'parse_partial')", (t_main,), UNIQUE)
    am(G, "RB5 do_gan_ket = 1.5", con, "insert into khoi_kien_truc(ten, do_gan_ket) values ('k', 1.5)", (), CHECK)
    am(G, "RB5 nguon_mo_ta không hợp lệ", con, "insert into khoi_kien_truc(ten, mo_ta, nguon_mo_ta) values ('k','m','x')", (), CHECK)
    am(G, "RB13 có mo_ta nhưng thiếu nguon_mo_ta", con, "insert into khoi_kien_truc(ten, mo_ta) values ('k','m')", (), CHECK)
    am(G, "RB20 khối là cha của chính nó (INSERT, chặn bởi CHECK)", con,
       "insert into khoi_kien_truc(ma_khoi, ten, ma_khoi_cha) values (77, 'k', 77)", (), CHECK)
    am(G, "RB20 khối là cha của chính nó (UPDATE, trigger chặn trước CHECK)", con,
       "update khoi_kien_truc set ma_khoi_cha=ma_khoi where ma_khoi=?", (khoi_goc,), "RB20")
    am(G, "RB20 chu trình hai khối", con, "update khoi_kien_truc set ma_khoi_cha=? where ma_khoi=?", (khoi_con, khoi_goc), "RB20")

    def nut_sql(**doi):
        d = dict(id_nut="x::y#class", loai_nut="class", nhan="y", ten_day_du="y", dong_bat_dau=1, dong_ket_thuc=2,
                 nguon_goc="ast", ma_tep=t_main)
        d.update(doi)
        return ("insert into nut (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))
    for ten, doi, mong in [
        ("RB6 loai_nut không hợp lệ", dict(loai_nut="x"), CHECK),
        ("RB6 nguon_goc không hợp lệ", dict(nguon_goc="x"), CHECK),
        ("RB10 class thiếu khoảng dòng", dict(dong_bat_dau=None, dong_ket_thuc=None), CHECK),
        ("RB10 dong_ket_thuc < dong_bat_dau", dict(dong_bat_dau=5, dong_ket_thuc=2), CHECK),
        ("RB10 dong_bat_dau = 0", dict(dong_bat_dau=0, dong_ket_thuc=2), CHECK),
        ("RB11 file không có ma_tep", dict(loai_nut="file", dong_bat_dau=None, dong_ket_thuc=None, ma_tep=None), CHECK),
        ("RB11 repository có ma_tep", dict(loai_nut="repository", dong_bat_dau=None, dong_ket_thuc=None), CHECK),
        ("RB11 test nhưng la_kiem_thu = 0", dict(loai_nut="test", la_kiem_thu=0), CHECK),
        ("RB15 id_nut trùng", dict(id_nut="lib/main.dart::AuthService#class"), UNIQUE),
        ("RB21 ma_tep không tồn tại", dict(ma_tep=999), FK),
        ("RB21 ma_khoi không tồn tại", dict(ma_khoi=999), FK),
    ]:
        s, p = nut_sql(**doi); am(G, ten, con, s, p, mong)

    def canh_sql(**doi):
        d = dict(ma_nut_nguon=n_build, ma_nut_dich=n_home, loai_canh="CALLS", muc_tin_cay="EXTRACTED",
                 diem_tin_cay=1.0, nguon_goc="ast", dong_bang_chung=30, cot_bang_chung=1)
        d.update(doi)
        return ("insert into canh (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))
    for ten, doi, mong in [
        ("RB7 loai_canh không hợp lệ", dict(loai_canh="X"), CHECK),
        ("RB7 muc_tin_cay không hợp lệ", dict(muc_tin_cay="X"), CHECK),
        ("RB7 diem_tin_cay = 1.2", dict(diem_tin_cay=1.2), CHECK),
        ("RB7 nguon_goc không hợp lệ", dict(nguon_goc="x"), CHECK),
        ("RB12 CALLS không có dòng bằng chứng", dict(dong_bang_chung=None, cot_bang_chung=None), CHECK),
        ("RB12 có cột mà không có dòng", dict(loai_canh="CONTAINS", dong_bang_chung=None), CHECK),
        ("RB16 cạnh trùng hoàn toàn", dict(ma_nut_dich=n_auth, cot_bang_chung=8), UNIQUE),
        ("RB22 dòng bằng chứng ngoài khoảng dòng nút nguồn", dict(dong_bang_chung=99), "RB22"),
        ("RB21 nút đích không tồn tại", dict(ma_nut_dich=999), FK),
    ]:
        s, p = canh_sql(**doi); am(G, ten, con, s, p, mong)
    am(G, "RB16 hai cạnh CONTAINS trùng (dòng NULL vẫn bị bắt)", con,
       "insert into canh (ma_nut_nguon, ma_nut_dich, loai_canh, muc_tin_cay, diem_tin_cay, nguon_goc) "
       "values (?, ?, 'CONTAINS', 'EXTRACTED', 1, 'ast')", (n_dir, n_f_login), UNIQUE)
    am(G, "RB22 sửa khoảng dòng nút làm bằng chứng nằm ngoài", con,
       "update nut set dong_bat_dau=31, dong_ket_thuc=58 where ma_nut=?", (n_build,), "RB22")
    am(G, "RB22 đổi dòng bằng chứng ra ngoài khoảng", con,
       "update canh set dong_bang_chung=2 where ma_nut_nguon=? and cot_bang_chung=8", (n_build,), "RB22")
    am(G, "RB21 xóa lần lập chỉ mục khi còn tệp tham chiếu", con, "delete from lan_lap_chi_muc where ma_lan=?", (lan,), FK)

    def tc_sql(**doi):
        d = dict(ma_nut_nguon=n_build, ten_tham_chieu="foo", loai_tham_chieu="CALLS", dong=1, cot=0)
        d.update(doi)
        return ("insert into tham_chieu_chua_phan_giai (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))
    for ten, doi, mong in [
        ("RB8 loai_tham_chieu không hợp lệ", dict(loai_tham_chieu="X"), CHECK),
        ("RB8 dong = 0", dict(dong=0), CHECK),
        ("RB8 cot = -1", dict(cot=-1), CHECK),
        ("RB8 trang_thai không hợp lệ", dict(trang_thai="x"), CHECK),
        ("RB18 tham chiếu trùng", dict(ten_tham_chieu="Navigator.push", loai_tham_chieu="NAVIGATES_TO", dong=50, cot=8), UNIQUE),
    ]:
        s, p = tc_sql(**doi); am(G, ten, con, s, p, mong)

    # v2: kieu_bien, moc_tep, lan_lap_chi_muc.thu_muc_con
    duong(G, "v2 ghi kiểu biến", con.execute("insert into kieu_bien (ma_nut, ten, kieu) values (?, '_auth', 'AuthService')", (n_build,)).rowcount == 1)
    am(G, "v2 kieu_bien trùng khóa (nút, tên)", con, "insert into kieu_bien (ma_nut, ten, kieu) values (?, '_auth', 'X')", (n_build,), UNIQUE)
    am(G, "v2 kieu_bien kiểu rỗng", con, "insert into kieu_bien (ma_nut, ten, kieu) values (?, 'x', '')", (n_build,), CHECK)
    am(G, "v2 kieu_bien nút không tồn tại", con, "insert into kieu_bien (ma_nut, ten, kieu) values (999999, 'x', 'T')", (), FK)
    duong(G, "v2 ghi mốc tệp", con.execute("insert into moc_tep values ('lib/a.dart', ?)", (sha("a"),)).rowcount == 1)
    am(G, "v2 moc_tep mã băm không phải hex thường", con, "insert into moc_tep values ('lib/b.dart', ?)", ("G" * 64,), CHECK)
    am(G, "v2 moc_tep đường dẫn tuyệt đối", con, "insert into moc_tep values ('/b.dart', ?)", (sha("b"),), CHECK)
    am(G, "v2 moc_tep đường dẫn có dấu gạch ngược", con, "insert into moc_tep values (char(108, 92, 98), ?)", (sha("b"),), CHECK)
    am(G, "v2 thu_muc_con rỗng", con, "update lan_lap_chi_muc set thu_muc_con = '' where ma_lan = ?", (lan,), CHECK)

    # v8: gom_anh trên lan_lap_chi_muc
    duong_chay(G, "v8 gom_anh = 1 hợp lệ", con, "update lan_lap_chi_muc set gom_anh = 1 where ma_lan = ?", (lan,))
    am(G, "v8 gom_anh = 2 không hợp lệ", con, "update lan_lap_chi_muc set gom_anh = 2 where ma_lan = ?", (lan,), CHECK)

    # v5: luong & buoc_luong
    luong_id = chen(con, "luong", ma_nut_vao=n_build, ten="Luồng đăng nhập", loai_vao="route",
                    mo_ta_vao="POST /login", so_buoc=2, so_tep=1, do_sau=1, diem=0.85, bi_cat=0)
    duong(G, "v5 ghi luong hợp lệ", luong_id > 0)
    chen(con, "buoc_luong", ma_luong=luong_id, thu_tu=0, ma_nut=n_build, do_sau=0, ma_nut_goi=None, dong_bang_chung=None)
    chen(con, "buoc_luong", ma_luong=luong_id, thu_tu=1, ma_nut=n_auth, do_sau=1, ma_nut_goi=n_build, dong_bang_chung=30)
    duong(G, "v5 ghi 2 bước luồng hợp lệ",
          con.execute("select count(*) from buoc_luong where ma_luong=?", (luong_id,)).fetchone()[0] == 2)

    def luong_sql(**doi):
        d = dict(ma_nut_vao=n_auth, ten="Luồng khác", loai_vao="main", mo_ta_vao=None,
                 so_buoc=2, so_tep=1, do_sau=1, diem=0.5, bi_cat=0)
        d.update(doi)
        return ("insert into luong (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))

    for ten, doi, mong in [
        ("v5 luong ten rỗng", dict(ten=""), CHECK),
        ("v5 luong loai_vao không hợp lệ", dict(loai_vao="cron"), CHECK),
        ("v5 luong mo_ta_vao quá 200 ký tự", dict(mo_ta_vao="x" * 201), CHECK),
        ("v5 luong so_buoc < 2", dict(so_buoc=1), CHECK),
        ("v5 luong so_tep < 1", dict(so_tep=0), CHECK),
        ("v5 luong do_sau < 1", dict(do_sau=0), CHECK),
        ("v5 luong diem > 1", dict(diem=1.1), CHECK),
        ("v5 luong diem < 0", dict(diem=-0.1), CHECK),
        ("v5 luong bi_cat = 2", dict(bi_cat=2), CHECK),
        ("v5 luong trùng ma_nut_vao", dict(ma_nut_vao=n_build), UNIQUE),
        ("v5 luong ma_nut_vao không tồn tại", dict(ma_nut_vao=999999), FK),
    ]:
        s, p = luong_sql(**doi); am(G, ten, con, s, p, mong)

    def buoc_sql(**doi):
        d = dict(ma_luong=luong_id, thu_tu=2, ma_nut=n_home, do_sau=2, ma_nut_goi=n_auth, dong_bang_chung=12)
        d.update(doi)
        return ("insert into buoc_luong (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))

    for ten, doi, mong in [
        ("v5 buoc_luong thu_tu âm", dict(thu_tu=-1), CHECK),
        ("v5 buoc_luong do_sau âm", dict(do_sau=-1), CHECK),
        ("v5 buoc_luong trùng (ma_luong, thu_tu)", dict(thu_tu=1), UNIQUE),
        ("v5 buoc_luong trùng (ma_luong, ma_nut)", dict(ma_nut=n_auth), UNIQUE),
        ("v5 buoc_luong ma_luong không tồn tại", dict(ma_luong=999999), FK),
        ("v5 buoc_luong ma_nut không tồn tại", dict(ma_nut=999999), FK),
        ("v5 buoc_luong ma_nut_goi không tồn tại", dict(ma_nut_goi=999999), FK),
    ]:
        s, p = buoc_sql(**doi); am(G, ten, con, s, p, mong)

    con.execute("savepoint s_luong")
    con.execute("delete from luong where ma_luong=?", (luong_id,))
    duong(G, "v5 xoá luong xoá dây chuyền buoc_luong",
          con.execute("select count(*) from buoc_luong where ma_luong=?", (luong_id,)).fetchone()[0] == 0)
    con.execute("rollback to s_luong"); con.execute("release s_luong")

    con.execute("savepoint s_nut_luong")
    con.execute("delete from nut where ma_nut=?", (n_build,))
    duong(G, "v5 xoá nut điểm vào xoá dây chuyền luong và buoc_luong",
          con.execute("select count(*) from luong where ma_luong=?", (luong_id,)).fetchone()[0] == 0
          and con.execute("select count(*) from buoc_luong where ma_luong=?", (luong_id,)).fetchone()[0] == 0)
    con.execute("rollback to s_nut_luong"); con.execute("release s_nut_luong")

    # v7: nhan_cum, ky_uc, bo_nho_dem_ngu_nghia
    chen(con, "nhan_cum", cum_id="0", ten="Xác thực người dùng", chu_ky_thanh_vien=sha("c0"), nguon="llm", tao_luc=2000)
    duong(G, "v7 ghi nhan_cum hợp lệ (llm)",
          con.execute("select count(*) from nhan_cum where cum_id='0'").fetchone()[0] == 1)
    duong_chay(G, "v7 ghi nhan_cum nguồn nguoi_dung", con,
               "insert into nhan_cum values ('1', 'Trang chủ', ?, 'nguoi_dung', 2001)", (sha("c1"),))
    am(G, "v7 nhan_cum ten toàn khoảng trắng", con,
       "insert into nhan_cum values ('2', '   ', ?, 'llm', 1)", (sha("c2"),), CHECK)
    am(G, "v7 nhan_cum chu_ky_thanh_vien sai độ dài", con,
       "insert into nhan_cum values ('2', 'X', 'short', 'llm', 1)", (), CHECK)
    am(G, "v7 nhan_cum nguon không hợp lệ", con,
       "insert into nhan_cum values ('2', 'X', ?, 'auto', 1)", (sha("c2"),), CHECK)
    am(G, "v7 nhan_cum trùng cum_id", con,
       "insert into nhan_cum values ('0', 'Khác', ?, 'llm', 1)", (sha("c2"),), UNIQUE)

    chen(con, "ky_uc", loai="lesson", noi_dung="Kiểm tra token trước khi ghi", node_ids_json='["a#function"]',
         ket_qua=None, tao_luc=2000, nguon="mcp")
    chen(con, "ky_uc", loai="danh_gia", noi_dung="Câu trả lời chính xác", node_ids_json="[]",
         ket_qua="huu_ich", tao_luc=2001, nguon="nguoi_dung")
    duong(G, "v7 ghi ky_uc hợp lệ (lesson + danh_gia)",
          con.execute("select count(*) from ky_uc").fetchone()[0] == 2)
    duong_chay(G, "v7 ky_uc các loại decision/incident/owner & nguồn tro_ly", con,
               "insert into ky_uc(loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon) values ('decision', 'Giữ WAL', '[]', NULL, 2002, 'tro_ly')")
    for ten, sql, tham_so in [
        ("v7 ky_uc loai không hợp lệ",
         "insert into ky_uc(loai, noi_dung, tao_luc, nguon) values ('note', 'abc', 1, 'mcp')", ()),
        ("v7 ky_uc noi_dung toàn khoảng trắng",
         "insert into ky_uc(loai, noi_dung, tao_luc, nguon) values ('lesson', '   ', 1, 'mcp')", ()),
        ("v7 ky_uc node_ids_json không phải JSON hợp lệ",
         "insert into ky_uc(loai, noi_dung, node_ids_json, tao_luc, nguon) values ('lesson', 'ok', '{bad', 1, 'mcp')", ()),
        ("v7 ky_uc node_ids_json không phải mảng JSON",
         "insert into ky_uc(loai, noi_dung, node_ids_json, tao_luc, nguon) values ('lesson', 'ok', '{\"a\":1}', 1, 'mcp')", ()),
        ("v7 ky_uc ket_qua không hợp lệ",
         "insert into ky_uc(loai, noi_dung, ket_qua, tao_luc, nguon) values ('danh_gia', 'ok', 'tot', 1, 'nguoi_dung')", ()),
        ("v7 ky_uc nguon không hợp lệ",
         "insert into ky_uc(loai, noi_dung, tao_luc, nguon) values ('lesson', 'ok', 1, 'bot')", ()),
        ("v7 ky_uc danh_gia thiếu ket_qua",
         "insert into ky_uc(loai, noi_dung, ket_qua, tao_luc, nguon) values ('danh_gia', 'ok', NULL, 1, 'nguoi_dung')", ()),
        ("v7 ky_uc lesson nhưng lại có ket_qua",
         "insert into ky_uc(loai, noi_dung, ket_qua, tao_luc, nguon) values ('lesson', 'ok', 'huu_ich', 1, 'mcp')", ()),
    ]:
        am(G, ten, con, sql, tham_so, CHECK)

    chen(con, "bo_nho_dem_ngu_nghia", khoa=sha("chunk-1"), ket_qua_json='{"nodes":[],"edges":[]}', tao_luc=2000)
    duong(G, "v7 ghi bo_nho_dem_ngu_nghia hợp lệ",
          con.execute("select count(*) from bo_nho_dem_ngu_nghia").fetchone()[0] == 1)
    am(G, "v7 bo_nho_dem_ngu_nghia khoa sai độ dài", con,
       "insert into bo_nho_dem_ngu_nghia values ('short', '{}', 1)", (), CHECK)
    am(G, "v7 bo_nho_dem_ngu_nghia ket_qua_json lỗi cú pháp", con,
       "insert into bo_nho_dem_ngu_nghia values (?, '{bad json', 1)", (sha("chunk-2"),), CHECK)
    am(G, "v7 bo_nho_dem_ngu_nghia trùng khoa", con,
       "insert into bo_nho_dem_ngu_nghia values (?, '{}', 2)", (sha("chunk-1"),), UNIQUE)

    # v9/v12/v14: db_bang, db_cot, db_khoa_ngoai, db_chi_muc, resolution_inputs_digest
    duong(G, "graph.sql đặt PRAGMA user_version = 14",
          con.execute("PRAGMA user_version").fetchone()[0] == 14)
    duong_chay(G, "v12 lan_lap_chi_muc.resolution_inputs_digest nhận SHA-256 hex 64 ký tự", con,
               "update lan_lap_chi_muc set resolution_inputs_digest = ? where ma_lan = ?", (sha("cfg"), lan))
    duong_chay(G, "v12 lan_lap_chi_muc.resolution_inputs_digest nhận NULL", con,
               "update lan_lap_chi_muc set resolution_inputs_digest = NULL where ma_lan = ?", (lan,))
    for ten, bad_digest in [
        ("v12 resolution_inputs_digest quá ngắn", "abc"),
        ("v12 resolution_inputs_digest quá dài", "a" * 65),
        ("v12 resolution_inputs_digest chứa chữ hoa", "A" * 64),
        ("v12 resolution_inputs_digest không phải hex", "g" * 64),
    ]:
        am(G, ten, con, "update lan_lap_chi_muc set resolution_inputs_digest = ? where ma_lan = ?", (bad_digest, lan), CHECK)
    n_tbl = nut("lib/main.dart::public.orders#table", "table", "orders", "public.orders", t_main, 1, 10)
    b_cust = chen(con, "db_bang", schema_ten="public", ten_bang="customers", ten_day_du="public.customers",
                  loai="table", nguon="sql", ma_tep=t_main, dong_bat_dau=1, dong_ket_thuc=5)
    b_ord = chen(con, "db_bang", ma_nut=n_tbl, schema_ten="public", ten_bang="orders", ten_day_du="public.orders",
                 loai="table", nguon="sql", mo_ta="Đơn hàng", ma_tep=t_main, dong_bat_dau=6, dong_ket_thuc=12,
                 xung_dot_json='[{"source":"orm","file":"lib/main.dart","line":8,"detail":"khác kiểu"}]')
    c_cust_id = chen(con, "db_cot", ma_bang=b_cust, ten_cot="id", kieu_du_lieu="uuid", is_pk=1, is_nullable=0, thu_tu=0)
    c_ord_id = chen(con, "db_cot", ma_bang=b_ord, ten_cot="id", kieu_du_lieu="uuid", is_pk=1, is_nullable=0, thu_tu=0)
    c_ord_cid = chen(con, "db_cot", ma_bang=b_ord, ten_cot="customer_id", kieu_du_lieu="uuid", is_fk=1, is_nullable=0, thu_tu=1)
    fk_ord = chen(con, "db_khoa_ngoai", ma_cot_nguon=c_ord_cid, ma_cot_dich=c_cust_id,
                  ten_rang_buoc="fk_orders_customer", on_delete="CASCADE", on_update="NO ACTION",
                  ma_tep=t_main, dong=9)
    idx_ord = chen(con, "db_chi_muc", ma_bang=b_ord, ten_chi_muc="idx_orders_customer_id",
                   is_unique=0, cot_json='["customer_id"]')
    duong(G, "v9 ghi db_bang, db_cot, db_khoa_ngoai, db_chi_muc hợp lệ",
          b_cust > 0 and b_ord > 0 and c_ord_id > 0 and fk_ord > 0 and idx_ord > 0)
    for ten, sql, tham_so, mong in [
        ("v9 db_bang trùng ten_day_du",
         "insert into db_bang(schema_ten, ten_bang, ten_day_du, loai, nguon) values ('public', 'orders', 'public.orders', 'table', 'sql')", (), UNIQUE),
        ("v9 db_bang loai không hợp lệ",
         "insert into db_bang(schema_ten, ten_bang, ten_day_du, loai, nguon) values ('public', 'x', 'public.x', 'trigger', 'sql')", (), CHECK),
        ("v9 db_bang nguon không hợp lệ",
         "insert into db_bang(schema_ten, ten_bang, ten_day_du, loai, nguon) values ('public', 'x', 'public.x', 'table', 'csv')", (), CHECK),
        ("v9 db_bang dong_ket_thuc < dong_bat_dau",
         "insert into db_bang(schema_ten, ten_bang, ten_day_du, loai, nguon, dong_bat_dau, dong_ket_thuc) values ('public', 'x', 'public.x', 'table', 'sql', 10, 5)", (), CHECK),
        ("v9 db_bang xung_dot_json không phải mảng JSON",
         "insert into db_bang(schema_ten, ten_bang, ten_day_du, loai, nguon, xung_dot_json) values ('public', 'x', 'public.x', 'table', 'sql', '{}')", (), CHECK),
        ("v9 db_cot trùng (ma_bang, ten_cot)",
         "insert into db_cot(ma_bang, ten_cot) values (?, 'id')", (b_ord,), UNIQUE),
        ("v9 db_cot is_pk = 2",
         "insert into db_cot(ma_bang, ten_cot, is_pk) values (?, 'z', 2)", (b_ord,), CHECK),
        ("v9 db_cot ma_bang không tồn tại",
         "insert into db_cot(ma_bang, ten_cot) values (999999, 'z')", (), FK),
        ("v9 db_khoa_ngoai on_delete không hợp lệ",
         "insert into db_khoa_ngoai(ma_cot_nguon, ma_cot_dich, on_delete) values (?, ?, 'DROP')", (c_ord_cid, c_cust_id), CHECK),
        ("v9 db_khoa_ngoai on_update không hợp lệ",
         "insert into db_khoa_ngoai(ma_cot_nguon, ma_cot_dich, on_update) values (?, ?, 'DROP')", (c_ord_cid, c_cust_id), CHECK),
        ("v9 db_khoa_ngoai ma_cot_dich không tồn tại",
         "insert into db_khoa_ngoai(ma_cot_nguon, ma_cot_dich) values (?, 999999)", (c_ord_cid,), FK),
        ("v9 db_chi_muc cot_json không phải mảng JSON",
         "insert into db_chi_muc(ma_bang, ten_chi_muc, cot_json) values (?, 'idx_bad', '{}')", (b_ord,), CHECK),
        ("v9 db_chi_muc is_unique = 2",
         "insert into db_chi_muc(ma_bang, ten_chi_muc, is_unique) values (?, 'idx_bad', 2)", (b_ord,), CHECK),
    ]:
        am(G, ten, con, sql, tham_so, mong)
    con.execute("savepoint s_db_nut")
    con.execute("delete from nut where ma_nut=?", (n_tbl,))
    duong(G, "v9 xoá nut đặt db_bang.ma_nut về NULL",
          con.execute("select ma_nut from db_bang where ma_bang=?", (b_ord,)).fetchone()[0] is None)
    con.execute("rollback to s_db_nut"); con.execute("release s_db_nut")
    con.execute("savepoint s_db_bang")
    con.execute("delete from db_bang where ma_bang=?", (b_ord,))
    duong(G, "v9 xoá db_bang xoá dây chuyền db_cot, db_khoa_ngoai và db_chi_muc",
          con.execute("select count(*) from db_cot where ma_bang=?", (b_ord,)).fetchone()[0] == 0
          and con.execute("select count(*) from db_khoa_ngoai where ma_fk=?", (fk_ord,)).fetchone()[0] == 0
          and con.execute("select count(*) from db_chi_muc where ma_bang=?", (b_ord,)).fetchone()[0] == 0)
    con.execute("rollback to s_db_bang"); con.execute("release s_db_bang")

    # v10: id_graphify, HTTP_CALLS/HANDLES, thu_tu_goi/nhan_dieu_khien/giai_thich, sieu_canh (RB38/RB39),
    #      anh_chup_kien_truc và ky_uc hai trục thời gian.
    duong_chay(G, "v10 ghi nut.id_graphify trùng được (không UNIQUE)", con,
               "update nut set id_graphify = 'shared_slug' where ma_nut in (?, ?)", (n_build, n_home))
    am(G, "v10 nut.id_graphify rỗng bị từ chối", con,
       "update nut set id_graphify = '' where ma_nut = ?", (n_build,), CHECK)
    am(G, "v10 nut.id_graphify quá 512 ký tự bị từ chối", con,
       "update nut set id_graphify = ? where ma_nut = ?", ("g" * 513, n_build), CHECK)

    n_route = nut("api/orders.ts::POST_/orders#route", "route", "POST /orders", "__route__POST__/orders", t_main, 1, 1)
    duong_chay(G, "v10 cạnh HTTP_CALLS kèm thu_tu_goi, nhan_dieu_khien và giai_thich hợp lệ", con,
               "insert into canh(ma_nut_nguon, ma_nut_dich, loai_canh, muc_tin_cay, diem_tin_cay, nguon_goc,"
               " dong_bang_chung, cot_bang_chung, thu_tu_goi, nhan_dieu_khien, giai_thich)"
               " values (?, ?, 'HTTP_CALLS', 'EXTRACTED', 0.9, 'ast', 35, 4, 0, 'await', 'Gọi API tạo đơn')",
               (n_build, n_route))
    duong_chay(G, "v10 cạnh HANDLES hợp lệ", con,
               "insert into canh(ma_nut_nguon, ma_nut_dich, loai_canh, muc_tin_cay, diem_tin_cay, nguon_goc,"
               " dong_bang_chung, cot_bang_chung) values (?, ?, 'HANDLES', 'EXTRACTED', 1.0, 'ast', 36, 0)",
               (n_build, n_route))
    duong_chay(G, "v10 tham_chieu_chua_phan_giai nhận HTTP_CALLS và HANDLES", con,
               "insert into tham_chieu_chua_phan_giai(ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot)"
               " values (?, '/orders', 'HTTP_CALLS', 37, 2)", (n_build,))
    for ten, doi, mong in [
        ("v10 RB12 HTTP_CALLS thiếu dong_bang_chung", dict(loai_canh="HTTP_CALLS", dong_bang_chung=None, cot_bang_chung=None), CHECK),
        ("v10 RB12 HANDLES thiếu dong_bang_chung", dict(loai_canh="HANDLES", dong_bang_chung=None, cot_bang_chung=None), CHECK),
        ("v10 canh.thu_tu_goi âm", dict(thu_tu_goi=-1, cot_bang_chung=99), CHECK),
        ("v10 canh.nhan_dieu_khien không hợp lệ", dict(nhan_dieu_khien="async", cot_bang_chung=98), CHECK),
        ("v10 canh.giai_thich vượt 2000 ký tự", dict(giai_thich="x" * 2001, cot_bang_chung=97), CHECK),
    ]:
        s, p = canh_sql(**doi); am(G, ten, con, s, p, mong)

    # Bảng 20-21: sieu_canh (RB38) + sieu_canh_thanh_vien + trigger RB39 + CASCADE
    sc_id = chen(con, "sieu_canh", id_sieu_canh="he_auth_flow", nhan="Luồng xác thực 3 bước",
                 loai_quan_he="collaborates", muc_tin_cay="INFERRED", diem_tin_cay=0.8,
                 nguon_goc="llm", giai_thich="3 thành phần phối hợp xác thực", ma_tep=t_main)
    chen(con, "sieu_canh_thanh_vien", ma_sieu_canh=sc_id, ma_nut=n_build, thu_tu=0)
    chen(con, "sieu_canh_thanh_vien", ma_sieu_canh=sc_id, ma_nut=n_auth, thu_tu=1)
    chen(con, "sieu_canh_thanh_vien", ma_sieu_canh=sc_id, ma_nut=n_home, thu_tu=2)
    duong(G, "v10 RB38 ghi sieu_canh và 3 thành viên hợp lệ",
          sc_id > 0 and con.execute("select count(*) from sieu_canh_thanh_vien where ma_sieu_canh=?", (sc_id,)).fetchone()[0] == 3)
    for ten, sql, tham_so, mong in [
        ("v10 RB38 sieu_canh trùng id_sieu_canh",
         "insert into sieu_canh(id_sieu_canh, nhan, loai_quan_he, muc_tin_cay, diem_tin_cay, nguon_goc)"
         " values ('he_auth_flow', 'x', 'rel', 'INFERRED', 0.5, 'llm')", (), UNIQUE),
        ("v10 RB38 sieu_canh nhan toàn khoảng trắng",
         "insert into sieu_canh(id_sieu_canh, nhan, loai_quan_he, muc_tin_cay, diem_tin_cay, nguon_goc)"
         " values ('he_2', '   ', 'rel', 'INFERRED', 0.5, 'llm')", (), CHECK),
        ("v10 RB38 sieu_canh giai_thich vượt 2000 ký tự",
         "insert into sieu_canh(id_sieu_canh, nhan, loai_quan_he, muc_tin_cay, diem_tin_cay, nguon_goc, giai_thich)"
         " values ('he_3', 'x', 'rel', 'INFERRED', 0.5, 'llm', ?)", ("y" * 2001,), CHECK),
        ("v10 sieu_canh_thanh_vien thu_tu âm",
         "insert into sieu_canh_thanh_vien(ma_sieu_canh, ma_nut, thu_tu) values (?, ?, -1)", (sc_id, n_route), CHECK),
    ]:
        am(G, ten, con, sql, tham_so, mong)

    con.execute("savepoint s_rb39")
    con.execute("delete from sieu_canh_thanh_vien where ma_sieu_canh = ?", (sc_id,))
    duong(G, "v10 RB39 trigger tự xóa sieu_canh mồ côi khi hết thành viên",
          con.execute("select count(*) from sieu_canh where ma_sieu_canh = ?", (sc_id,)).fetchone()[0] == 0)
    con.execute("rollback to s_rb39"); con.execute("release s_rb39")

    con.execute("savepoint s_sc_tep")
    con.execute("delete from tep where ma_tep = ?", (t_main,))
    duong(G, "v10 xóa tep xóa dây chuyền sieu_canh và sieu_canh_thanh_vien",
          con.execute("select count(*) from sieu_canh where ma_sieu_canh = ?", (sc_id,)).fetchone()[0] == 0
          and con.execute("select count(*) from sieu_canh_thanh_vien where ma_sieu_canh = ?", (sc_id,)).fetchone()[0] == 0)
    con.execute("rollback to s_sc_tep"); con.execute("release s_sc_tep")

    # Bảng 22: anh_chup_kien_truc
    snap_id = chen(con, "anh_chup_kien_truc", commit_sha="a" * 40, tao_luc=3000, kien_truc_json='{"blocks":[],"links":[]}')
    duong(G, "v10 ghi anh_chup_kien_truc hợp lệ", snap_id > 0)
    am(G, "v10 anh_chup_kien_truc commit_sha ngắn", con,
       "insert into anh_chup_kien_truc(commit_sha, tao_luc, kien_truc_json) values ('abc', 1, '{}')", (), CHECK)
    am(G, "v10 anh_chup_kien_truc JSON lỗi", con,
       "insert into anh_chup_kien_truc(commit_sha, tao_luc, kien_truc_json) values (?, 1, '{bad')", ("b" * 40,), CHECK)

    # ky_uc hai trục thời gian
    k1 = chen(con, "ky_uc", loai="decision", noi_dung="Dùng SQLite v10", tao_luc=4000, nguon="nguoi_dung",
              valid_from_commit="c" * 40, trang_thai="hieu_luc")
    k2 = chen(con, "ky_uc", loai="decision", noi_dung="Thay thế quyết định cũ", tao_luc=4100, nguon="nguoi_dung",
              valid_from_commit="d" * 40, trang_thai="hieu_luc")
    duong_chay(G, "v10 ky_uc chuyển trạng thái het_hieu_luc + superseded_by hợp lệ", con,
               "update ky_uc set trang_thai='het_hieu_luc', invalid_at=4100, expired_at=4100, superseded_by=? where id=?",
               (k2, k1))
    am(G, "v10 ky_uc trang_thai không hợp lệ", con,
       "insert into ky_uc(loai, noi_dung, tao_luc, nguon, trang_thai) values ('lesson', 'x', 1, 'mcp', 'xoa')", (), CHECK)
    am(G, "v10 ky_uc valid_from_commit ngắn", con,
       "insert into ky_uc(loai, noi_dung, tao_luc, nguon, valid_from_commit) values ('lesson', 'x', 1, 'mcp', 'short')",
       (), CHECK)

    # v13: sieu_canh_thanh_vien.vai_tro (G022 B11), ky_uc.valid_at (G030 H07), vet_chay_lan & vet_chay_quan_sat (G029 F04/F05)
    duong_chay(G, "v13 sieu_canh_thanh_vien.vai_tro nhận NULL và chuỗi <= 64 ký tự", con,
               "update sieu_canh_thanh_vien set vai_tro = ? where ma_sieu_canh = ? and ma_nut = ?",
               ("entry", sc_id, n_build))
    duong_chay(G, "v13 sieu_canh_thanh_vien.vai_tro nhận đúng 64 ký tự", con,
               "update sieu_canh_thanh_vien set vai_tro = ? where ma_sieu_canh = ? and ma_nut = ?",
               ("r" * 64, sc_id, n_auth))
    am(G, "v13 sieu_canh_thanh_vien.vai_tro vượt 64 ký tự", con,
       "update sieu_canh_thanh_vien set vai_tro = ? where ma_sieu_canh = ? and ma_nut = ?",
       ("r" * 65, sc_id, n_build), CHECK)

    duong(G, "v13 ky_uc.valid_at mặc định NULL cho bản ghi cũ",
          con.execute("select valid_at from ky_uc where id = ?", (k1,)).fetchone()[0] is None)
    duong_chay(G, "v13 ky_uc.valid_at lưu mốc hiệu lực bitemporal hợp lệ", con,
               "insert into ky_uc(loai, noi_dung, tao_luc, nguon, valid_at, invalid_at) values ('decision', 'Quyết định B', 10, 'nguoi_dung', 5, 12)")

    r1_id = chen(con, "vet_chay_lan", run_id="run-1", dinh_dang="nexgraph_json", loai_tin_hieu="call_count",
                 source_fingerprint=sha("run-1"), commit_sha="a" * 40, nap_luc=5000)
    r2_id = chen(con, "vet_chay_lan", run_id="run-2", dinh_dang="coverage_py", loai_tin_hieu="line_coverage",
                 source_fingerprint=sha("run-2"), commit_sha=None, nap_luc=0)
    duong(G, "v13 ghi vet_chay_lan hợp lệ (R1 + R2)", r1_id > 0 and r2_id > 0)
    duong_chay(G, "v13 vet_chay_lan nhận đủ dinh_dang và loai_tin_hieu hợp lệ", con,
               "insert into vet_chay_lan(run_id, dinh_dang, loai_tin_hieu, source_fingerprint, nap_luc) values"
               " ('r-ist', 'istanbul', 'line_coverage', ?, 1),"
               " ('r-v8', 'v8', 'cpu_sample', ?, 1),"
               " ('r-cpu', 'cpu_profile', 'cpu_sample', ?, 1),"
               " ('r-pprof', 'pprof', 'cpu_sample', ?, 1),"
               " ('r-har', 'har', 'http_request', ?, 1),"
               " ('r-otlp', 'otlp', 'span', ?, 1)",
               (sha("1"), sha("2"), sha("3"), sha("4"), sha("5"), sha("6")))

    obs1 = chen(con, "vet_chay_quan_sat", ma_lan_chay=r1_id, ma_nut_nguon=n_build, ma_nut_dich=n_auth,
                ma_tep=t_login, dong=30, cot=8, loai_tin_hieu="call_count", don_vi="calls", so_luong=2.0)
    obs2 = chen(con, "vet_chay_quan_sat", ma_lan_chay=r1_id, ma_nut_nguon=None, ma_nut_dich=None,
                ma_tep=t_login, dong=7, cot=None, loai_tin_hieu="line_coverage", don_vi="lines", so_luong=1.0)
    obs_r2 = chen(con, "vet_chay_quan_sat", ma_lan_chay=r2_id, ma_nut_nguon=n_auth, ma_nut_dich=None,
                  ma_tep=None, dong=None, cot=None, loai_tin_hieu="cpu_sample", don_vi="samples", so_luong=0.0)
    duong(G, "v13 ghi vet_chay_quan_sat hợp lệ (call_count, line_coverage theo tệp, cpu_sample theo nút)",
          obs1 > 0 and obs2 > 0 and obs_r2 > 0)

    con.execute("savepoint s_vc_del_r1")
    con.execute("delete from vet_chay_lan where ma_lan_chay = ?", (r1_id,))
    duong(G, "v13 xóa vet_chay_lan R1 chỉ xóa quan sát của R1, giữ R2 và cạnh tĩnh",
          con.execute("select count(*) from vet_chay_quan_sat where ma_lan_chay = ?", (r1_id,)).fetchone()[0] == 0
          and con.execute("select count(*) from vet_chay_quan_sat where ma_lan_chay = ?", (r2_id,)).fetchone()[0] == 1
          and con.execute("select count(*) from canh where loai_canh = 'CALLS'").fetchone()[0] == 2)
    con.execute("rollback to s_vc_del_r1"); con.execute("release s_vc_del_r1")

    con.execute("savepoint s_vc_del_tep")
    con.execute("delete from tep where ma_tep = ?", (t_login,))
    duong(G, "v13 xóa tep xóa dây chuyền vet_chay_quan_sat tham chiếu tệp đó",
          con.execute("select count(*) from vet_chay_quan_sat where ma_quan_sat in (?, ?)", (obs1, obs2)).fetchone()[0] == 0
          and con.execute("select count(*) from vet_chay_quan_sat where ma_quan_sat = ?", (obs_r2,)).fetchone()[0] == 1)
    con.execute("rollback to s_vc_del_tep"); con.execute("release s_vc_del_tep")

    def vcl_sql(**doi):
        d = dict(run_id="run-new", dinh_dang="nexgraph_json", loai_tin_hieu="call_count",
                 source_fingerprint=sha("new"), commit_sha="b" * 40, nap_luc=10)
        d.update(doi)
        return ("insert into vet_chay_lan (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))

    for ten, doi, mong in [
        ("v13 vet_chay_lan run_id toàn khoảng trắng", dict(run_id="   "), CHECK),
        ("v13 vet_chay_lan run_id quá 128 ký tự", dict(run_id="r" * 129), CHECK),
        ("v13 vet_chay_lan trùng run_id", dict(run_id="run-1"), UNIQUE),
        ("v13 vet_chay_lan dinh_dang không hợp lệ", dict(dinh_dang="xml"), CHECK),
        ("v13 vet_chay_lan loai_tin_hieu không hợp lệ", dict(loai_tin_hieu="memory"), CHECK),
        ("v13 vet_chay_lan source_fingerprint ngắn", dict(source_fingerprint="abc"), CHECK),
        ("v13 vet_chay_lan source_fingerprint có chữ hoa", dict(source_fingerprint="A" * 64), CHECK),
        ("v13 vet_chay_lan source_fingerprint không phải hex", dict(source_fingerprint="g" * 64), CHECK),
        ("v13 vet_chay_lan commit_sha ngắn", dict(commit_sha="short"), CHECK),
        ("v13 vet_chay_lan commit_sha quá 64 ký tự", dict(commit_sha="a" * 65), CHECK),
        ("v13 vet_chay_lan nap_luc âm", dict(nap_luc=-1), CHECK),
    ]:
        s, p = vcl_sql(**doi); am(G, ten, con, s, p, mong)

    def vcqs_sql(**doi):
        d = dict(ma_lan_chay=r1_id, ma_nut_nguon=n_build, ma_nut_dich=n_auth, ma_tep=t_login,
                 dong=30, cot=8, loai_tin_hieu="call_count", don_vi="calls", so_luong=1.0)
        d.update(doi)
        return ("insert into vet_chay_quan_sat (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))

    for ten, doi, mong in [
        ("v13 vet_chay_quan_sat ma_lan_chay không tồn tại", dict(ma_lan_chay=999999), FK),
        ("v13 vet_chay_quan_sat ma_nut_nguon không tồn tại", dict(ma_nut_nguon=999999), FK),
        ("v13 vet_chay_quan_sat ma_nut_dich không tồn tại", dict(ma_nut_dich=999999), FK),
        ("v13 vet_chay_quan_sat ma_tep không tồn tại", dict(ma_tep=999999), FK),
        ("v13 vet_chay_quan_sat dong = 0", dict(dong=0), CHECK),
        ("v13 vet_chay_quan_sat cot = -1", dict(cot=-1), CHECK),
        ("v13 vet_chay_quan_sat có cot nhưng thiếu dong", dict(dong=None, cot=0), CHECK),
        ("v13 vet_chay_quan_sat thiếu cả ma_tep và ma_nut_nguon", dict(ma_tep=None, ma_nut_nguon=None), CHECK),
        ("v13 vet_chay_quan_sat loai_tin_hieu không hợp lệ", dict(loai_tin_hieu="gc"), CHECK),
        ("v13 vet_chay_quan_sat don_vi toàn khoảng trắng", dict(don_vi="   "), CHECK),
        ("v13 vet_chay_quan_sat don_vi quá 32 ký tự", dict(don_vi="u" * 33), CHECK),
        ("v13 vet_chay_quan_sat so_luong âm", dict(so_luong=-0.5), CHECK),
    ]:
        s, p = vcqs_sql(**doi); am(G, ten, con, s, p, mong)

    # v14: vet_chay_lan.dinh_dang ('playwright_trace') & vet_chay_http_quan_sat (G043 E11)
    r_pw = chen(con, "vet_chay_lan", run_id="run-pw", dinh_dang="playwright_trace", loai_tin_hieu="http_request",
                source_fingerprint=sha("run-pw"), commit_sha=None, nap_luc=6000)
    duong(G, "v14 vet_chay_lan nhận dinh_dang = 'playwright_trace'", r_pw > 0)
    h1 = chen(con, "vet_chay_http_quan_sat", ma_lan_chay=r_pw, method="GET", path_pattern="/orders",
              status_code=200, so_luong=3, ma_nut_route=n_route)
    h_null = chen(con, "vet_chay_http_quan_sat", ma_lan_chay=r_pw, method="POST", path_pattern="/orders/:id",
                  status_code=None, so_luong=1, ma_nut_route=None)
    duong(G, "v14 ghi vet_chay_http_quan_sat hợp lệ (status 200 & status NULL)", h1 > 0 and h_null > 0)
    duong_chay(G, "v14 vet_chay_http_quan_sat nhận đủ 8 method hợp lệ", con,
               "insert into vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong) values"
               " (?, 'PUT', '/a', 201, 1), (?, 'PATCH', '/b', 204, 1), (?, 'DELETE', '/c', 404, 1),"
               " (?, 'HEAD', '/d', 100, 1), (?, 'OPTIONS', '/e', 599, 1), (?, 'ALL', '/f', 500, 1)",
               (r_pw, r_pw, r_pw, r_pw, r_pw, r_pw))

    con.execute("savepoint s_vchttp_nut")
    con.execute("delete from nut where ma_nut = ?", (n_route,))
    duong(G, "v14 xóa nut route đặt vet_chay_http_quan_sat.ma_nut_route về NULL",
          con.execute("select ma_nut_route from vet_chay_http_quan_sat where ma_http_qs = ?", (h1,)).fetchone()[0] is None)
    con.execute("rollback to s_vchttp_nut"); con.execute("release s_vchttp_nut")

    con.execute("savepoint s_vchttp_del")
    con.execute("delete from vet_chay_lan where ma_lan_chay = ?", (r_pw,))
    duong(G, "v14 xóa vet_chay_lan xóa dây chuyền vet_chay_http_quan_sat",
          con.execute("select count(*) from vet_chay_http_quan_sat where ma_lan_chay = ?", (r_pw,)).fetchone()[0] == 0)
    con.execute("rollback to s_vchttp_del"); con.execute("release s_vchttp_del")

    def vchttp_sql(**doi):
        d = dict(ma_lan_chay=r_pw, method="GET", path_pattern="/items", status_code=200, so_luong=1, ma_nut_route=None)
        d.update(doi)
        return ("insert into vet_chay_http_quan_sat (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))

    for ten, doi, mong in [
        ("v14 vet_chay_http_quan_sat ma_lan_chay không tồn tại", dict(ma_lan_chay=999999), FK),
        ("v14 vet_chay_http_quan_sat ma_nut_route không tồn tại", dict(ma_nut_route=999999), FK),
        ("v14 vet_chay_http_quan_sat method không hợp lệ", dict(method="TRACE"), CHECK),
        ("v14 vet_chay_http_quan_sat path_pattern chứa ?query", dict(path_pattern="/orders?token=secret"), CHECK),
        ("v14 vet_chay_http_quan_sat path_pattern chứa #fragment", dict(path_pattern="/orders#top"), CHECK),
        ("v14 vet_chay_http_quan_sat path_pattern không bắt đầu bằng /", dict(path_pattern="orders"), CHECK),
        ("v14 vet_chay_http_quan_sat path_pattern rỗng", dict(path_pattern="   "), CHECK),
        ("v14 vet_chay_http_quan_sat path_pattern quá 512 ký tự", dict(path_pattern="/" + "a" * 512), CHECK),
        ("v14 vet_chay_http_quan_sat status_code < 100", dict(status_code=99), CHECK),
        ("v14 vet_chay_http_quan_sat status_code > 599", dict(status_code=600), CHECK),
        ("v14 vet_chay_http_quan_sat so_luong < 1", dict(so_luong=0), CHECK),
        ("v14 vet_chay_http_quan_sat uq_vchttp_entry trùng khi status_code IS NULL",
         dict(method="POST", path_pattern="/orders/:id", status_code=None), UNIQUE),
        ("v14 vet_chay_http_quan_sat uq_vchttp_entry trùng khi status_code = 200",
         dict(method="GET", path_pattern="/orders", status_code=200), UNIQUE),
    ]:
        s, p = vchttp_sql(**doi); am(G, ten, con, s, p, mong)
    con.close()


# ------------------------------------------------------------ CSDL cá nhân (app.sql v9)
def kiem_thu_ca_nhan():
    P = "Cá nhân"
    con = mo("app.sql")
    duong(P, "app.sql đặt PRAGMA user_version = 9",
          con.execute("PRAGMA user_version").fetchone()[0] == 9)
    tables = {r[0] for r in con.execute("select name from sqlite_master where type='table'")}
    triggers = {r[0] for r in con.execute("select name from sqlite_master where type='trigger'")}
    duong(P, "app.sql v9 có đúng 12 bảng và 0 trigger chết",
          tables == {
              "du_an_da_mo",
              "ai_theo_du_an",
              "chu_thich_db",
              "tuy_chon_the",
              "bao_cao_ghim",
              "tien_do_hoc",
              "lo_trinh_hoc",
              "so_dieu_tra",
              "ghi_chu_neo",
              "luat_kien_truc",
              "moc_vi_pham_kien_truc",
              "hunk_da_doc",
          } and triggers == set(),
          f"tables={sorted(tables)}, triggers={sorted(triggers)}")

    ma_da = str(uuid.uuid4())
    chen(con, "du_an_da_mo", ma_du_an=ma_da, duong_dan_tuyet_doi="/workspace/bookstore_app", ten="bookstore_app",
         noi_luu="trong_du_an", mo_lan_cuoi=1)
    chen(con, "ai_theo_du_an", ma_du_an=ma_da, bat=1, kieu_ket_noi="direct", ten_model="gpt-4o-mini")

    duong(P, "Dữ liệu mẫu nạp được (du_an_da_mo + ai_theo_du_an)",
          con.execute("select count(*) from du_an_da_mo").fetchone()[0] == 1
          and con.execute("select bat from ai_theo_du_an where ma_du_an=?", (ma_da,)).fetchone()[0] == 1)
    for dd in ["C:\\workspace\\demo_app", "C:/workspace/demo_app", "\\\\server\\share\\app"]:
        duong_chay(P, f"RB24 đường dẫn tuyệt đối hợp lệ: {dd}", con,
                   "insert into du_an_da_mo (ma_du_an, duong_dan_tuyet_doi, ten, noi_luu, mo_lan_cuoi) values (?, ?, 'x', 'thu_muc_app', 1)",
                   (str(uuid.uuid4()), dd))
    duong_chay(P, "ai_theo_du_an kieu_ket_noi = 'app' hợp lệ", con,
               "update ai_theo_du_an set kieu_ket_noi='app', ten_model=NULL where ma_du_an=?", (ma_da,))
    duong_chay(P, "ai_theo_du_an kieu_ket_noi = NULL hợp lệ", con,
               "update ai_theo_du_an set bat=0, kieu_ket_noi=NULL where ma_du_an=?", (ma_da,))

    chen(con, "chu_thich_db", ma_du_an=ma_da, loai="column_desc", khoa="public.Order.status", gia_tri="Trạng thái đơn",
         cap_nhat_luc=1)
    duong_chay(P, "v5 chu_thich_db nhận đủ 5 loại", con,
               "insert into chu_thich_db (ma_du_an, loai, khoa, gia_tri, cap_nhat_luc) values"
               " (?, 'table_desc', 't', 'a', 1), (?, 'relation_label', 'r', 'a', 1), (?, 'dfd_label', 'p', 'a', 1),"
               " (?, 'dfd_actor', 'a', 'a', 1)", (ma_da, ma_da, ma_da, ma_da))

    # v6: tuy_chon_the, bao_cao_ghim, tien_do_hoc
    chen(con, "tuy_chon_the", ma_du_an=ma_da,
         cau_hinh_json='[{"id":"arch","pinned":true,"hidden":false,"order":0}]', cap_nhat_luc=1700000000000)
    duong_chay(P, "v6 tuy_chon_the nhận '__default__'", con,
               "insert into tuy_chon_the (ma_du_an, cau_hinh_json, cap_nhat_luc) values ('__default__', '[]', 0)")
    chen(con, "bao_cao_ghim", ma_du_an=ma_da, view_id="api", tieu_de="Danh mục API",
         loai="table", du_lieu_json='{"rows":[]}', tao_luc=1700000000001)
    duong_chay(P, "v6 bao_cao_ghim nhận đủ 5 loại", con,
               "insert into bao_cao_ghim (ma_du_an, view_id, tieu_de, loai, du_lieu_json, tao_luc) values"
               " (?, 'overview', 'Tóm tắt', 'summary', '{}', 1),"
               " (?, 'c4', 'Sơ đồ C4', 'diagram', '{}', 2),"
               " (?, 'stack', 'Số liệu', 'metrics', '{}', 3),"
               " (?, 'db', 'Bằng chứng', 'evidence', '{}', 4)", (ma_da, ma_da, ma_da, ma_da))
    chen(con, "tien_do_hoc", ma_du_an=ma_da, chang_id="stage-1", trang_thai="dang_hoc",
         diem_quiz=80, cap_nhat_luc=1700000000002)
    duong_chay(P, "v6 tien_do_hoc nhận đủ 3 trạng thái và điểm NULL/0/100", con,
               "insert into tien_do_hoc (ma_du_an, chang_id, trang_thai, diem_quiz, cap_nhat_luc) values"
               " (?, 'stage-0', 'chua_hoc', NULL, 0),"
               " (?, 'stage-2', 'da_hieu', 100, 1),"
               " (?, 'stage-3', 'da_hieu', 0, 2)", (ma_da, ma_da, ma_da))

    # v7: lo_trinh_hoc & so_dieu_tra
    chen(con, "lo_trinh_hoc", id="trail-1", project_id=ma_da, title="Luồng đăng nhập",
         payload_json='{"steps":[{"id":"s1"}],"current":1,"viewport":{"zoom":1.0},"filters":{},"anchors":[],"notes":""}',
         revision=1, updated_at=1700000000003, user_edited_at=1700000000003)
    duong(P, "v7 ghi lo_trinh_hoc hợp lệ",
          con.execute("select count(*) from lo_trinh_hoc where id='trail-1'").fetchone()[0] == 1)

    chen(con, "so_dieu_tra", id="inv-1", project_id=ma_da, title="Kiểm chứng ghi danh",
         status="open", payload_json='{"claims":[],"revisions":[]}',
         version=1, updated_at=1700000000004, created_at=1700000000004)
    duong_chay(P, "v7 so_dieu_tra nhận đủ 4 trạng thái (open/inconclusive/verified/closed)", con,
               "insert into so_dieu_tra (id, project_id, title, status, payload_json, version, updated_at, created_at) values"
               " ('inv-2', ?, 'Q2', 'inconclusive', '{}', 1, 1, 1),"
               " ('inv-3', ?, 'Q3', 'verified', '{}', 1, 1, 1),"
               " ('inv-4', ?, 'Q4', 'closed', '{}', 1, 1, 1)", (ma_da, ma_da, ma_da))

    # v8: ghi_chu_neo (G030 H06)
    chen(con, "ghi_chu_neo", id="note-1", project_id=ma_da, rel_path="lib/main.dart", line=12,
         node_id="lib/main.dart::AuthService#class", content_digest=sha("line-12"),
         body="Ghi chú riêng tư", author="user", created_at=1700000000005, updated_at=1700000000005)
    duong(P, "v8 ghi ghi_chu_neo mặc định shared=0 và rebind_status='bound'",
          con.execute("select shared, rebind_status from ghi_chu_neo where id='note-1'").fetchone()[:] == (0, "bound"))
    duong_chay(P, "v8 ghi_chu_neo nhận shared=1, node_id=NULL, nex_pinned và các rebind_status hợp lệ", con,
               "insert into ghi_chu_neo (id, project_id, rel_path, line, node_id, content_digest, body, shared, rebind_status, author, created_at, updated_at) values"
               " ('note-2', ?, 'lib/a.dart', 1, NULL, ?, 'Đã chia sẻ', 1, 'ambiguous', 'nex_pinned', 0, 0),"
               " ('note-3', ?, 'lib/b.dart', 5, NULL, ?, 'Chưa gắn lại', 0, 'unbound', 'user', 1, 2)",
               (ma_da, sha("n2"), ma_da, sha("n3")))

    # v9: luat_kien_truc, moc_vi_pham_kien_truc (G035) & hunk_da_doc (G038)
    chen(con, "luat_kien_truc", id="rule-1", project_id=ma_da, rule_set_hash=sha("rules-v1"),
         version=1, payload_json='{"rules":[{"id":"no-ui-db","kind":"forbidden"}]}',
         created_at=1700000000006, updated_at=1700000000006)
    duong(P, "v9 ghi luat_kien_truc hợp lệ",
          con.execute("select version from luat_kien_truc where id='rule-1'").fetchone()[0] == 1)
    chen(con, "moc_vi_pham_kien_truc", id="base-1", project_id=ma_da, rule_set_hash=sha("rules-v1"),
         scope_digest=sha("scope-1"), scope_json='{"scope":"src"}',
         violations_json='[{"granularity":"file","stable_id":"src/ui/page.ts->src/db/repo.ts"}]',
         created_at=1700000000007, updated_at=1700000000007)
    duong(P, "v9 ghi moc_vi_pham_kien_truc hợp lệ",
          con.execute("select count(*) from moc_vi_pham_kien_truc where id='base-1'").fetchone()[0] == 1)
    chen(con, "hunk_da_doc", project_id=ma_da, repo_key="origin/main", base_sha="a" * 40, head_sha="b" * 40,
         file_path="src/orders.ts", hunk_digest=sha("hunk-1"), read_at=1700000000008)
    duong(P, "v9 ghi hunk_da_doc hợp lệ",
          con.execute("select count(*) from hunk_da_doc where project_id=? and file_path='src/orders.ts'", (ma_da,)).fetchone()[0] == 1)

    con.execute("savepoint s")
    con.execute("delete from du_an_da_mo where ma_du_an=?", (ma_da,))
    duong(P, "Xóa du_an_da_mo xóa dây chuyền ai_theo_du_an nhưng giữ tuy_chon_the, bao_cao_ghim, tien_do_hoc, lo_trinh_hoc, so_dieu_tra, ghi_chu_neo, luat_kien_truc, moc_vi_pham_kien_truc, hunk_da_doc",
          con.execute("select count(*) from ai_theo_du_an").fetchone()[0] == 0
          and con.execute("select count(*) from tuy_chon_the where ma_du_an=?", (ma_da,)).fetchone()[0] == 1
          and con.execute("select count(*) from bao_cao_ghim where ma_du_an=?", (ma_da,)).fetchone()[0] == 1
          and con.execute("select count(*) from tien_do_hoc where ma_du_an=?", (ma_da,)).fetchone()[0] == 1
          and con.execute("select count(*) from lo_trinh_hoc where project_id=?", (ma_da,)).fetchone()[0] == 1
          and con.execute("select count(*) from so_dieu_tra where project_id=?", (ma_da,)).fetchone()[0] == 1
          and con.execute("select count(*) from ghi_chu_neo where project_id=?", (ma_da,)).fetchone()[0] == 1
          and con.execute("select count(*) from luat_kien_truc where project_id=?", (ma_da,)).fetchone()[0] == 1
          and con.execute("select count(*) from moc_vi_pham_kien_truc where project_id=?", (ma_da,)).fetchone()[0] == 1
          and con.execute("select count(*) from hunk_da_doc where project_id=?", (ma_da,)).fetchone()[0] == 1)
    con.execute("rollback to s"); con.execute("release s")

    ins = lambda b, d: ("insert into %s (%s) values (%s)" % (b, ",".join(d), ",".join("?" * len(d))), tuple(d.values()))
    D = lambda **kw: kw
    ca = [
        ("RB24 noi_luu không hợp lệ", *ins("du_an_da_mo", D(ma_du_an=str(uuid.uuid4()), duong_dan_tuyet_doi="/a", ten="x", noi_luu="x", mo_lan_cuoi=1)), CHECK),
        ("RB24 đường dẫn tương đối", *ins("du_an_da_mo", D(ma_du_an=str(uuid.uuid4()), duong_dan_tuyet_doi="a/b", ten="x", noi_luu="thu_muc_app", mo_lan_cuoi=1)), CHECK),
        ("RB24 đường dẫn trùng", *ins("du_an_da_mo", D(ma_du_an=str(uuid.uuid4()), duong_dan_tuyet_doi="/workspace/bookstore_app", ten="x", noi_luu="thu_muc_app", mo_lan_cuoi=1)), UNIQUE),
        ("RB24 ma_du_an sai độ dài", *ins("du_an_da_mo", D(ma_du_an="short", duong_dan_tuyet_doi="/b", ten="x", noi_luu="thu_muc_app", mo_lan_cuoi=1)), CHECK),
        ("RB24 ten rỗng", *ins("du_an_da_mo", D(ma_du_an=str(uuid.uuid4()), duong_dan_tuyet_doi="/c", ten="", noi_luu="thu_muc_app", mo_lan_cuoi=1)), CHECK),
        ("v2 da_go = 2 không hợp lệ", *ins("du_an_da_mo", D(ma_du_an=str(uuid.uuid4()), duong_dan_tuyet_doi="/d", ten="x", noi_luu="thu_muc_app", mo_lan_cuoi=1, da_go=2)), CHECK),
        ("ai_theo_du_an bat = 2 không hợp lệ", "update ai_theo_du_an set bat=2 where ma_du_an=?", (ma_da,), CHECK),
        ("ai_theo_du_an kieu_ket_noi không hợp lệ", "update ai_theo_du_an set kieu_ket_noi='acp' where ma_du_an=?", (ma_da,), CHECK),
        ("ai_theo_du_an ten_model quá 200 ký tự", "update ai_theo_du_an set ten_model=? where ma_du_an=?", ("m" * 201, ma_da), CHECK),
        ("ai_theo_du_an ma_du_an không tồn tại", *ins("ai_theo_du_an", D(ma_du_an=str(uuid.uuid4()), bat=1)), FK),
        ("ai_theo_du_an trùng khóa chính ma_du_an", *ins("ai_theo_du_an", D(ma_du_an=ma_da, bat=0)), UNIQUE),
        ("v5 chu_thich_db loai không hợp lệ", *ins("chu_thich_db", D(ma_du_an=ma_da, loai="x", khoa="public.Order", gia_tri="a", cap_nhat_luc=1)), CHECK),
        ("v5 chu_thich_db khoa rỗng", *ins("chu_thich_db", D(ma_du_an=ma_da, loai="table_desc", khoa=" ", gia_tri="a", cap_nhat_luc=1)), CHECK),
        ("v5 chu_thich_db gia_tri rỗng", *ins("chu_thich_db", D(ma_du_an=ma_da, loai="table_desc", khoa="public.Order", gia_tri="", cap_nhat_luc=1)), CHECK),
        ("v5 chu_thich_db gia_tri quá 2000 ký tự", *ins("chu_thich_db", D(ma_du_an=ma_da, loai="table_desc", khoa="public.Order", gia_tri="a" * 2001, cap_nhat_luc=1)), CHECK),
        ("v5 chu_thich_db trùng khoá", *ins("chu_thich_db", D(ma_du_an=ma_da, loai="column_desc", khoa="public.Order.status", gia_tri="b", cap_nhat_luc=2)), UNIQUE),
        ("v6 tuy_chon_the ma_du_an không hợp lệ", *ins("tuy_chon_the", D(ma_du_an="bad", cau_hinh_json="[]", cap_nhat_luc=1)), CHECK),
        ("v6 tuy_chon_the cau_hinh_json JSON lỗi", *ins("tuy_chon_the", D(ma_du_an=str(uuid.uuid4()), cau_hinh_json="[bad", cap_nhat_luc=1)), CHECK),
        ("v6 tuy_chon_the cau_hinh_json không phải mảng", *ins("tuy_chon_the", D(ma_du_an=str(uuid.uuid4()), cau_hinh_json="{}", cap_nhat_luc=1)), CHECK),
        ("v6 tuy_chon_the cap_nhat_luc âm", *ins("tuy_chon_the", D(ma_du_an=str(uuid.uuid4()), cau_hinh_json="[]", cap_nhat_luc=-1)), CHECK),
        ("v6 tuy_chon_the trùng ma_du_an", *ins("tuy_chon_the", D(ma_du_an=ma_da, cau_hinh_json="[]", cap_nhat_luc=2)), UNIQUE),
        ("v6 bao_cao_ghim ma_du_an sai độ dài", *ins("bao_cao_ghim", D(ma_du_an="__default__", view_id="api", tieu_de="T", loai="table", du_lieu_json="{}", tao_luc=1)), CHECK),
        ("v6 bao_cao_ghim view_id toàn khoảng trắng", *ins("bao_cao_ghim", D(ma_du_an=ma_da, view_id="   ", tieu_de="T", loai="table", du_lieu_json="{}", tao_luc=1)), CHECK),
        ("v6 bao_cao_ghim view_id quá 64 ký tự", *ins("bao_cao_ghim", D(ma_du_an=ma_da, view_id="v" * 65, tieu_de="T", loai="table", du_lieu_json="{}", tao_luc=1)), CHECK),
        ("v6 bao_cao_ghim tieu_de toàn khoảng trắng", *ins("bao_cao_ghim", D(ma_du_an=ma_da, view_id="api", tieu_de="  ", loai="table", du_lieu_json="{}", tao_luc=1)), CHECK),
        ("v6 bao_cao_ghim tieu_de quá 255 ký tự", *ins("bao_cao_ghim", D(ma_du_an=ma_da, view_id="api", tieu_de="t" * 256, loai="table", du_lieu_json="{}", tao_luc=1)), CHECK),
        ("v6 bao_cao_ghim loai không hợp lệ", *ins("bao_cao_ghim", D(ma_du_an=ma_da, view_id="api", tieu_de="T", loai="chart", du_lieu_json="{}", tao_luc=1)), CHECK),
        ("v6 bao_cao_ghim du_lieu_json JSON lỗi", *ins("bao_cao_ghim", D(ma_du_an=ma_da, view_id="api", tieu_de="T", loai="table", du_lieu_json="{bad", tao_luc=1)), CHECK),
        ("v6 bao_cao_ghim tao_luc âm", *ins("bao_cao_ghim", D(ma_du_an=ma_da, view_id="api", tieu_de="T", loai="table", du_lieu_json="{}", tao_luc=-1)), CHECK),
        ("v6 tien_do_hoc ma_du_an sai độ dài", *ins("tien_do_hoc", D(ma_du_an="short", chang_id="s1", trang_thai="chua_hoc", cap_nhat_luc=1)), CHECK),
        ("v6 tien_do_hoc chang_id rỗng", *ins("tien_do_hoc", D(ma_du_an=ma_da, chang_id="  ", trang_thai="chua_hoc", cap_nhat_luc=1)), CHECK),
        ("v6 tien_do_hoc chang_id quá 128 ký tự", *ins("tien_do_hoc", D(ma_du_an=ma_da, chang_id="c" * 129, trang_thai="chua_hoc", cap_nhat_luc=1)), CHECK),
        ("v6 tien_do_hoc trang_thai không hợp lệ", *ins("tien_do_hoc", D(ma_du_an=ma_da, chang_id="s2", trang_thai="bo_qua", cap_nhat_luc=1)), CHECK),
        ("v6 tien_do_hoc diem_quiz âm", *ins("tien_do_hoc", D(ma_du_an=ma_da, chang_id="s2", trang_thai="da_hieu", diem_quiz=-1, cap_nhat_luc=1)), CHECK),
        ("v6 tien_do_hoc diem_quiz quá 100", *ins("tien_do_hoc", D(ma_du_an=ma_da, chang_id="s2", trang_thai="da_hieu", diem_quiz=101, cap_nhat_luc=1)), CHECK),
        ("v6 tien_do_hoc cap_nhat_luc âm", *ins("tien_do_hoc", D(ma_du_an=ma_da, chang_id="s2", trang_thai="chua_hoc", cap_nhat_luc=-1)), CHECK),
        ("v6 tien_do_hoc trùng (ma_du_an, chang_id)", *ins("tien_do_hoc", D(ma_du_an=ma_da, chang_id="stage-1", trang_thai="da_hieu", cap_nhat_luc=2)), UNIQUE),
        ("v7 lo_trinh_hoc id rỗng", *ins("lo_trinh_hoc", D(id="  ", project_id=ma_da, title="T", payload_json="{}", revision=1, updated_at=1, user_edited_at=1)), CHECK),
        ("v7 lo_trinh_hoc id quá 128 ký tự", *ins("lo_trinh_hoc", D(id="t" * 129, project_id=ma_da, title="T", payload_json="{}", revision=1, updated_at=1, user_edited_at=1)), CHECK),
        ("v7 lo_trinh_hoc project_id sai độ dài", *ins("lo_trinh_hoc", D(id="t2", project_id="short", title="T", payload_json="{}", revision=1, updated_at=1, user_edited_at=1)), CHECK),
        ("v7 lo_trinh_hoc title toàn khoảng trắng", *ins("lo_trinh_hoc", D(id="t2", project_id=ma_da, title="   ", payload_json="{}", revision=1, updated_at=1, user_edited_at=1)), CHECK),
        ("v7 lo_trinh_hoc payload_json không phải object", *ins("lo_trinh_hoc", D(id="t2", project_id=ma_da, title="T", payload_json="[]", revision=1, updated_at=1, user_edited_at=1)), CHECK),
        ("v7 lo_trinh_hoc payload_json JSON lỗi", *ins("lo_trinh_hoc", D(id="t2", project_id=ma_da, title="T", payload_json="{bad", revision=1, updated_at=1, user_edited_at=1)), CHECK),
        ("v7 lo_trinh_hoc revision < 1", *ins("lo_trinh_hoc", D(id="t2", project_id=ma_da, title="T", payload_json="{}", revision=0, updated_at=1, user_edited_at=1)), CHECK),
        ("v7 lo_trinh_hoc user_edited_at âm", *ins("lo_trinh_hoc", D(id="t2", project_id=ma_da, title="T", payload_json="{}", revision=1, updated_at=1, user_edited_at=-1)), CHECK),
        ("v7 lo_trinh_hoc trùng id", *ins("lo_trinh_hoc", D(id="trail-1", project_id=ma_da, title="T", payload_json="{}", revision=1, updated_at=1, user_edited_at=1)), UNIQUE),
        ("v7 so_dieu_tra id rỗng", *ins("so_dieu_tra", D(id="  ", project_id=ma_da, title="T", status="open", payload_json="{}", version=1, updated_at=1, created_at=1)), CHECK),
        ("v7 so_dieu_tra project_id sai độ dài", *ins("so_dieu_tra", D(id="i2", project_id="short", title="T", status="open", payload_json="{}", version=1, updated_at=1, created_at=1)), CHECK),
        ("v7 so_dieu_tra status không hợp lệ", *ins("so_dieu_tra", D(id="i2", project_id=ma_da, title="T", status="invalid", payload_json="{}", version=1, updated_at=1, created_at=1)), CHECK),
        ("v7 so_dieu_tra payload_json không phải object", *ins("so_dieu_tra", D(id="i2", project_id=ma_da, title="T", status="open", payload_json="[]", version=1, updated_at=1, created_at=1)), CHECK),
        ("v7 so_dieu_tra version < 1", *ins("so_dieu_tra", D(id="i2", project_id=ma_da, title="T", status="open", payload_json="{}", version=0, updated_at=1, created_at=1)), CHECK),
        ("v7 so_dieu_tra created_at âm", *ins("so_dieu_tra", D(id="i2", project_id=ma_da, title="T", status="open", payload_json="{}", version=1, updated_at=1, created_at=-1)), CHECK),
        ("v7 so_dieu_tra trùng id", *ins("so_dieu_tra", D(id="inv-1", project_id=ma_da, title="T", status="open", payload_json="{}", version=1, updated_at=1, created_at=1)), UNIQUE),
        ("v8 ghi_chu_neo id rỗng", *ins("ghi_chu_neo", D(id="  ", project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo id quá 128 ký tự", *ins("ghi_chu_neo", D(id="n" * 129, project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo trùng id", *ins("ghi_chu_neo", D(id="note-1", project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=1)), UNIQUE),
        ("v8 ghi_chu_neo project_id sai độ dài", *ins("ghi_chu_neo", D(id="n2", project_id="short", rel_path="a.py", line=1, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo rel_path rỗng", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="   ", line=1, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo rel_path quá 1024 ký tự", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a" * 1025, line=1, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo rel_path bắt đầu bằng /", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="/a.py", line=1, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo rel_path chứa \\", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a\\b.py", line=1, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo line = 0", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=0, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo content_digest ngắn", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest="abc", body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo content_digest có chữ hoa", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest="A" * 64, body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo content_digest không phải hex", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest="g" * 64, body="b", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo body toàn khoảng trắng", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="   ", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo body quá 8000 ký tự", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="b" * 8001, author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo shared = 2", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="b", shared=2, author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo rebind_status không hợp lệ", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="b", rebind_status="lost", author="user", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo author không hợp lệ", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="b", author="system", created_at=1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo created_at âm", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="b", author="user", created_at=-1, updated_at=1)), CHECK),
        ("v8 ghi_chu_neo updated_at âm", *ins("ghi_chu_neo", D(id="n2", project_id=ma_da, rel_path="a.py", line=1, content_digest=sha("x"), body="b", author="user", created_at=1, updated_at=-1)), CHECK),
        ("v9 luat_kien_truc id rỗng", *ins("luat_kien_truc", D(id="   ", project_id=ma_da, rule_set_hash=sha("r"), version=1, payload_json="{}", created_at=1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc id quá 128 ký tự", *ins("luat_kien_truc", D(id="r" * 129, project_id=ma_da, rule_set_hash=sha("r"), version=1, payload_json="{}", created_at=1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc trùng id", *ins("luat_kien_truc", D(id="rule-1", project_id=ma_da, rule_set_hash=sha("r"), version=1, payload_json="{}", created_at=1, updated_at=1)), UNIQUE),
        ("v9 luat_kien_truc project_id sai độ dài", *ins("luat_kien_truc", D(id="r2", project_id="short", rule_set_hash=sha("r"), version=1, payload_json="{}", created_at=1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc rule_set_hash ngắn", *ins("luat_kien_truc", D(id="r2", project_id=ma_da, rule_set_hash="abc", version=1, payload_json="{}", created_at=1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc rule_set_hash có chữ hoa", *ins("luat_kien_truc", D(id="r2", project_id=ma_da, rule_set_hash="A" * 64, version=1, payload_json="{}", created_at=1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc rule_set_hash không phải hex", *ins("luat_kien_truc", D(id="r2", project_id=ma_da, rule_set_hash="g" * 64, version=1, payload_json="{}", created_at=1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc version < 1", *ins("luat_kien_truc", D(id="r2", project_id=ma_da, rule_set_hash=sha("r"), version=0, payload_json="{}", created_at=1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc payload_json không phải object", *ins("luat_kien_truc", D(id="r2", project_id=ma_da, rule_set_hash=sha("r"), version=1, payload_json="[]", created_at=1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc payload_json JSON lỗi", *ins("luat_kien_truc", D(id="r2", project_id=ma_da, rule_set_hash=sha("r"), version=1, payload_json="{bad", created_at=1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc created_at âm", *ins("luat_kien_truc", D(id="r2", project_id=ma_da, rule_set_hash=sha("r"), version=1, payload_json="{}", created_at=-1, updated_at=1)), CHECK),
        ("v9 luat_kien_truc updated_at âm", *ins("luat_kien_truc", D(id="r2", project_id=ma_da, rule_set_hash=sha("r"), version=1, payload_json="{}", created_at=1, updated_at=-1)), CHECK),
        ("v9 moc_vi_pham_kien_truc id rỗng", *ins("moc_vi_pham_kien_truc", D(id="  ", project_id=ma_da, rule_set_hash=sha("r"), scope_digest=sha("s"), scope_json="{}", violations_json="[]", created_at=1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc id quá 128 ký tự", *ins("moc_vi_pham_kien_truc", D(id="b" * 129, project_id=ma_da, rule_set_hash=sha("r"), scope_digest=sha("s"), scope_json="{}", violations_json="[]", created_at=1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc trùng id", *ins("moc_vi_pham_kien_truc", D(id="base-1", project_id=ma_da, rule_set_hash=sha("r"), scope_digest=sha("s"), scope_json="{}", violations_json="[]", created_at=1, updated_at=1)), UNIQUE),
        ("v9 moc_vi_pham_kien_truc project_id sai độ dài", *ins("moc_vi_pham_kien_truc", D(id="b2", project_id="short", rule_set_hash=sha("r"), scope_digest=sha("s"), scope_json="{}", violations_json="[]", created_at=1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc rule_set_hash có chữ hoa", *ins("moc_vi_pham_kien_truc", D(id="b2", project_id=ma_da, rule_set_hash="A" * 64, scope_digest=sha("s"), scope_json="{}", violations_json="[]", created_at=1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc scope_digest ngắn", *ins("moc_vi_pham_kien_truc", D(id="b2", project_id=ma_da, rule_set_hash=sha("r"), scope_digest="abc", scope_json="{}", violations_json="[]", created_at=1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc scope_digest không phải hex", *ins("moc_vi_pham_kien_truc", D(id="b2", project_id=ma_da, rule_set_hash=sha("r"), scope_digest="g" * 64, scope_json="{}", violations_json="[]", created_at=1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc scope_json không phải object", *ins("moc_vi_pham_kien_truc", D(id="b2", project_id=ma_da, rule_set_hash=sha("r"), scope_digest=sha("s"), scope_json="[]", violations_json="[]", created_at=1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc violations_json không phải array", *ins("moc_vi_pham_kien_truc", D(id="b2", project_id=ma_da, rule_set_hash=sha("r"), scope_digest=sha("s"), scope_json="{}", violations_json="{}", created_at=1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc violations_json JSON lỗi", *ins("moc_vi_pham_kien_truc", D(id="b2", project_id=ma_da, rule_set_hash=sha("r"), scope_digest=sha("s"), scope_json="{}", violations_json="[bad", created_at=1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc created_at âm", *ins("moc_vi_pham_kien_truc", D(id="b2", project_id=ma_da, rule_set_hash=sha("r"), scope_digest=sha("s"), scope_json="{}", violations_json="[]", created_at=-1, updated_at=1)), CHECK),
        ("v9 moc_vi_pham_kien_truc updated_at âm", *ins("moc_vi_pham_kien_truc", D(id="b2", project_id=ma_da, rule_set_hash=sha("r"), scope_digest=sha("s"), scope_json="{}", violations_json="[]", created_at=1, updated_at=-1)), CHECK),
        ("v9 hunk_da_doc project_id sai độ dài", *ins("hunk_da_doc", D(project_id="short", repo_key="r", base_sha="a" * 40, head_sha="b" * 40, file_path="a.ts", hunk_digest=sha("h"), read_at=1)), CHECK),
        ("v9 hunk_da_doc repo_key rỗng", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="   ", base_sha="a" * 40, head_sha="b" * 40, file_path="a.ts", hunk_digest=sha("h"), read_at=1)), CHECK),
        ("v9 hunk_da_doc repo_key quá 255 ký tự", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r" * 256, base_sha="a" * 40, head_sha="b" * 40, file_path="a.ts", hunk_digest=sha("h"), read_at=1)), CHECK),
        ("v9 hunk_da_doc base_sha ngắn", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r", base_sha="a" * 39, head_sha="b" * 40, file_path="a.ts", hunk_digest=sha("h"), read_at=1)), CHECK),
        ("v9 hunk_da_doc base_sha quá 64 ký tự", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r", base_sha="a" * 65, head_sha="b" * 40, file_path="a.ts", hunk_digest=sha("h"), read_at=1)), CHECK),
        ("v9 hunk_da_doc head_sha ngắn", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r", base_sha="a" * 40, head_sha="b" * 39, file_path="a.ts", hunk_digest=sha("h"), read_at=1)), CHECK),
        ("v9 hunk_da_doc file_path rỗng", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r", base_sha="a" * 40, head_sha="b" * 40, file_path="   ", hunk_digest=sha("h"), read_at=1)), CHECK),
        ("v9 hunk_da_doc file_path bắt đầu bằng /", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r", base_sha="a" * 40, head_sha="b" * 40, file_path="/a.ts", hunk_digest=sha("h"), read_at=1)), CHECK),
        ("v9 hunk_da_doc file_path chứa \\", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r", base_sha="a" * 40, head_sha="b" * 40, file_path="src\\a.ts", hunk_digest=sha("h"), read_at=1)), CHECK),
        ("v9 hunk_da_doc hunk_digest có chữ hoa", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r", base_sha="a" * 40, head_sha="b" * 40, file_path="a.ts", hunk_digest="A" * 64, read_at=1)), CHECK),
        ("v9 hunk_da_doc hunk_digest không phải hex", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r", base_sha="a" * 40, head_sha="b" * 40, file_path="a.ts", hunk_digest="g" * 64, read_at=1)), CHECK),
        ("v9 hunk_da_doc read_at âm", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="r", base_sha="a" * 40, head_sha="b" * 40, file_path="a.ts", hunk_digest=sha("h"), read_at=-1)), CHECK),
        ("v9 hunk_da_doc trùng PK", *ins("hunk_da_doc", D(project_id=ma_da, repo_key="origin/main", base_sha="a" * 40, head_sha="b" * 40, file_path="src/orders.ts", hunk_digest=sha("hunk-1"), read_at=2)), UNIQUE),
    ]
    for ten, sql, tham_so, mong in ca:
        am(P, ten, con, sql, tham_so, mong)
    con.close()


# ------------------------------------------------------------ CSDL graph chung (global.sql v1)
def kiem_thu_global():
    GL = "Graph chung"
    con = mo("global.sql")

    duong(GL, "global.sql đặt PRAGMA user_version = 2",
          con.execute("PRAGMA user_version").fetchone()[0] == 2)
    da_a, da_b = str(uuid.uuid4()), str(uuid.uuid4())
    chen(con, "du_an_chung", ma_du_an=da_a, them_luc=1000)
    chen(con, "du_an_chung", ma_du_an=da_b, them_luc=1001)
    chen(con, "canh_lien_repo", du_an_nguon=da_a, id_nut_nguon="src/cart.ts::checkout#function",
         du_an_dich=da_b, id_nut_dich="src/calc.ts::add#method", loai_canh="CALLS",
         loai_con="member_call", muc_tin_cay="INFERRED", diem_tin_cay=0.75,
         tep_bang_chung="src/cart.ts", dong_bang_chung=12)
    duong(GL, "Dữ liệu mẫu global nạp được (2 dự án, 1 cạnh liên repo)",
          con.execute("select count(*) from du_an_chung").fetchone()[0] == 2
          and con.execute("select count(*) from canh_lien_repo").fetchone()[0] == 1)
    duong_chay(GL, "canh_lien_repo REFERENCES/import_symbol không có dong_bang_chung", con,
               "insert into canh_lien_repo(du_an_nguon, id_nut_nguon, du_an_dich, id_nut_dich, loai_canh, loai_con, diem_tin_cay)"
               " values (?, 'a#f', ?, 'b#c', 'REFERENCES', 'import_symbol', 0.6)", (da_a, da_b))
    duong_chay(GL, "canh_lien_repo loai_con = 'same_type_as' hợp lệ", con,
               "insert into canh_lien_repo(du_an_nguon, id_nut_nguon, du_an_dich, id_nut_dich, loai_canh, loai_con, diem_tin_cay)"
               " values (?, 'a#t', ?, 'b#t', 'REFERENCES', 'same_type_as', 0.5)", (da_a, da_b))
    duong_chay(GL, "canh_lien_repo v2 HTTP_CALLS + http_route + AMBIGUOUS hợp lệ", con,
               "insert into canh_lien_repo(du_an_nguon, id_nut_nguon, du_an_dich, id_nut_dich, loai_canh, loai_con,"
               " muc_tin_cay, diem_tin_cay, tep_bang_chung, dong_bang_chung)"
               " values (?, 'ui/api.ts::fetchOrders#function', ?, 'srv/orders.ts::list#method', 'HTTP_CALLS', 'http_route',"
               " 'AMBIGUOUS', 0.45, 'ui/api.ts', 14)", (da_a, da_b))

    con.execute("savepoint s_gl_src")
    con.execute("delete from du_an_chung where ma_du_an=?", (da_a,))
    duong(GL, "Xóa dự án nguồn xóa dây chuyền canh_lien_repo",
          con.execute("select count(*) from canh_lien_repo").fetchone()[0] == 0)
    con.execute("rollback to s_gl_src"); con.execute("release s_gl_src")

    con.execute("savepoint s_gl_dst")
    con.execute("delete from du_an_chung where ma_du_an=?", (da_b,))
    duong(GL, "Xóa dự án đích xóa dây chuyền canh_lien_repo",
          con.execute("select count(*) from canh_lien_repo").fetchone()[0] == 0)
    con.execute("rollback to s_gl_dst"); con.execute("release s_gl_dst")

    def clr_sql(**doi):
        d = dict(du_an_nguon=da_a, id_nut_nguon="x#f", du_an_dich=da_b, id_nut_dich="y#f",
                 loai_canh="CALLS", loai_con="member_call", muc_tin_cay="INFERRED",
                 diem_tin_cay=0.7, tep_bang_chung="x.ts", dong_bang_chung=3)
        d.update(doi)
        return ("insert into canh_lien_repo (" + ",".join(d) + ") values (" + ",".join("?" * len(d)) + ")", tuple(d.values()))

    am(GL, "du_an_chung ma_du_an sai độ dài", con, "insert into du_an_chung values ('short', 1)", (), CHECK)
    am(GL, "du_an_chung trùng ma_du_an", con, "insert into du_an_chung values (?, 2)", (da_a,), UNIQUE)
    for ten, doi, mong in [
        ("canh_lien_repo tự nối chính dự án (du_an_nguon = du_an_dich)", dict(du_an_dich=da_a), CHECK),
        ("canh_lien_repo id_nut_nguon rỗng", dict(id_nut_nguon=""), CHECK),
        ("canh_lien_repo id_nut_dich rỗng", dict(id_nut_dich=""), CHECK),
        ("canh_lien_repo loai_canh không hợp lệ", dict(loai_canh="IMPORTS"), CHECK),
        ("canh_lien_repo loai_con không hợp lệ", dict(loai_con="other"), CHECK),
        ("canh_lien_repo muc_tin_cay phải là INFERRED/AMBIGUOUS", dict(muc_tin_cay="EXTRACTED"), CHECK),
        ("canh_lien_repo diem_tin_cay > 1", dict(diem_tin_cay=1.2), CHECK),
        ("canh_lien_repo diem_tin_cay < 0", dict(diem_tin_cay=-0.1), CHECK),
        ("canh_lien_repo dong_bang_chung = 0", dict(dong_bang_chung=0), CHECK),
        ("canh_lien_repo trùng khoá duy nhất",
         dict(id_nut_nguon="src/cart.ts::checkout#function", id_nut_dich="src/calc.ts::add#method"), UNIQUE),
        ("canh_lien_repo du_an_nguon không tồn tại", dict(du_an_nguon=str(uuid.uuid4())), FK),
        ("canh_lien_repo du_an_dich không tồn tại", dict(du_an_dich=str(uuid.uuid4())), FK),
    ]:
        s, p = clr_sql(**doi); am(GL, ten, con, s, p, mong)
    con.close()


def kiem_thu_pragma():
    """S6: mọi kết nối kiểm thử phải giữ trusted_schema = OFF và foreign_keys = ON."""
    for ten in ("graph.sql", "app.sql", "global.sql"):
        con = mo(ten)
        try:
            duong("PRAGMA an toàn", f"{ten}: trusted_schema = OFF",
                  con.execute("PRAGMA trusted_schema").fetchone()[0] == 0)
            duong("PRAGMA an toàn", f"{ten}: foreign_keys = ON",
                  con.execute("PRAGMA foreign_keys").fetchone()[0] == 1)
        finally:
            con.close()


def main():
    kiem_thu_pragma()
    kiem_thu_do_thi()
    kiem_thu_ca_nhan()
    kiem_thu_global()
    loi = [k for k in ket_qua if not k[2]]
    nhom_cu = None
    for nhom, ten, dat, ghi in ket_qua:
        if nhom != nhom_cu:
            print(f"\n== {nhom} ==")
            nhom_cu = nhom
        print(f"  [{'ĐẠT' if dat else 'LỖI'}] {ten}" + (f"   -> {ghi}" if ghi and not dat else ""))
    print(f"\nTổng: {len(ket_qua)} ca, đạt {len(ket_qua) - len(loi)}, lỗi {len(loi)}.")
    sys.exit(1 if loi else 0)


if __name__ == "__main__":
    main()
