import { describe, expect, it } from 'vitest'
import { createDelimitedChunkParser, delimiterFor, paginateDelimited, parseDelimited } from './csv'

describe('parseDelimited', () => {
  it('tách ô và ghi dòng nguồn của từng bản ghi', () => {
    const table = parseDelimited('id,tên,điểm\n1,An,9\n2,Bình,8', ',')
    expect(table.rows).toEqual([['id', 'tên', 'điểm'], ['1', 'An', '9'], ['2', 'Bình', '8']])
    expect(table.lines).toEqual([1, 2, 3])
    expect(table.columns).toBe(3)
    expect(table.truncated).toBe(false)
  })

  it('ô trong ngoặc kép giữ dấu phẩy và ngoặc kép lặp đôi thành một', () => {
    const table = parseDelimited('họ tên,ghi chú\n"Nguyễn, Văn A","nói ""xin chào"""\n"",x', ',')
    expect(table.rows[1]).toEqual(['Nguyễn, Văn A', 'nói "xin chào"'])
    expect(table.rows[2]).toEqual(['', 'x'])
  })

  it('ô có xuống dòng là một bản ghi trải nhiều dòng; dòng nguồn của bản ghi sau vẫn đúng', () => {
    const table = parseDelimited('a,b\n"một\nhai\nba",x\ntiếp,y\n', ',')
    expect(table.rows).toEqual([['a', 'b'], ['một\nhai\nba', 'x'], ['tiếp', 'y']])
    expect(table.lines).toEqual([1, 2, 5])
  })

  it('giữ chỉ số dòng vật lý [1, 2, 4] cho ô nháy trải 2 dòng và bản ghi kế tiếp', () => {
    const table = parseDelimited('a,b\n"dong 2\ndong 3",1\ndong4,2', ',')
    expect(table.lines).toEqual([1, 2, 4])
    expect(table.rows).toEqual([['a', 'b'], ['dong 2\ndong 3', '1'], ['dong4', '2']])
    expect(table.rows.length).toBe(3)
  })

  it('chấp nhận CRLF và CR đơn, nhưng giữ nguyên CRLF và CR trong ô trích dẫn', () => {
    const crlf = parseDelimited('a,b\r\n1,2\r\n3,4\r\n', ',')
    expect(crlf.rows).toEqual([['a', 'b'], ['1', '2'], ['3', '4']])
    expect(crlf.lines).toEqual([1, 2, 3]) // \r\n là một lần xuống dòng, không phải hai
    expect(parseDelimited('a\rb\r', ',').rows).toEqual([['a'], ['b']])
    expect(parseDelimited('a,b\r\n"x\r\ny",z\r\nq,r', ',').lines).toEqual([1, 2, 4]) // \r\n trong ô trích dẫn cũng chỉ tính một dòng
    expect(parseDelimited('a,b\r\n"x\r\ny",z', ',').rows[1]).toEqual(['x\r\ny', 'z'])
    expect(parseDelimited('a,b\r"x\ry",z\rq,r', ',').lines).toEqual([1, 2, 4])
  })

  it('TSV: dấu tab phân cách, dấu phẩy là chữ thường', () => {
    const table = parseDelimited('a\tb,c\n"d\te"\tf', '\t')
    expect(table.rows).toEqual([['a', 'b,c'], ['d\te', 'f']])
  })

  it('dòng thiếu cột không bị độn; `columns` là bản ghi dài nhất', () => {
    const table = parseDelimited('a,b,c\n1\n1,2,3,4\n,', ',')
    expect(table.rows).toEqual([['a', 'b', 'c'], ['1'], ['1', '2', '3', '4'], ['', '']])
    expect(table.columns).toBe(4)
  })

  it('bỏ dòng trống nhưng giữ bản ghi chỉ có ô rỗng; dòng nguồn không lệch', () => {
    const table = parseDelimited('a,b\n\n   \n,\nx,y\n\n', ',')
    expect(table.rows).toEqual([['a', 'b'], ['', ''], ['x', 'y']])
    expect(table.lines).toEqual([1, 4, 5])
  })

  it('ngoặc kép giữa ô là chữ thường; chữ sau ngoặc đóng nối vào ô', () => {
    expect(parseDelimited('5" ống,"ab"cd,"x"y"z', ',').rows).toEqual([['5" ống', 'abcd', 'xy"z']])
  })

  it('ngoặc kép không đóng nuốt phần còn lại thay vì treo', () => {
    expect(parseDelimited('a,"b\nc,d', ',').rows).toEqual([['a', 'b\nc,d']])
  })

  it('văn bản rỗng không có bản ghi', () => {
    expect(parseDelimited('', ',')).toEqual({ rows: [], columns: 0, lines: [], truncated: false })
    expect(parseDelimited('\n\n', ',').rows).toEqual([])
  })

  it('dừng ở `limit` và chỉ báo cắt khi còn bản ghi thật phía sau', () => {
    const cut = parseDelimited('h\n1\n2\n3\n', ',', 2)
    expect(cut.rows).toEqual([['h'], ['1']])
    expect(cut.truncated).toBe(true)
    // Đúng `limit` bản ghi, phần sau chỉ là dòng trống: không cắt.
    const whole = parseDelimited('h\n1\n\n\n', ',', 2)
    expect(whole.rows).toEqual([['h'], ['1']])
    expect(whole.truncated).toBe(false)
  })
})

describe('delimiterFor', () => {
  it('chọn dấu phân cách theo đuôi, không phân biệt hoa thường', () => {
    expect(delimiterFor('data.csv')).toBe(',')
    expect(delimiterFor('a/b/DATA.TSV')).toBe('\t')
  })

  it('không nhận đuôi giả', () => {
    for (const file of ['data.csv.bak', 'csv', 'thư mục.csv/tệp', 'data.constructor', 'data.csv\n']) expect(delimiterFor(file)).toBeNull()
  })
})

describe('createDelimitedChunkParser & paginateDelimited (G048)', () => {
  it('giữ nguyên UTF-8 đa byte, ngoặc kép, escape "" và CRLF khi cắt byte đúng mọi ranh giới', () => {
    const source = '\uFEFFtên,ghi chú\r\n"Nguyễn ""Văn""\r\nÁnh 😀","phần 1\r\nphần 2"\r\nBình,xong\r\n'
    const single = parseDelimited(source.slice(1), ',')
    const bytes = new TextEncoder().encode(source)

    // Ép cắt qua từng 1 byte, 2 byte, 3 byte để kiểm tra UTF-8 multi-byte + "" + \r\n trên ranh giới chunk.
    for (const step of [1, 2, 3, 5, 7]) {
      const parser = createDelimitedChunkParser({ delimiter: ',' })
      for (let i = 0; i < bytes.length; i += step) {
        parser.pushBytes(bytes.subarray(i, i + step))
      }
      const rows = parser.finish()
      expect(rows.map((r) => r.cells)).toEqual(single.rows)
      expect(rows.map((r) => r.line)).toEqual(single.lines)
      expect(rows[1]?.endLine).toBe(4)
      expect(rows[2]?.line).toBe(5)
    }
  })

  it('phân trang trả đủ next_page_cursor, continuation, match_count và giữ chỉ số dòng vật lý khi đảo thứ tự', () => {
    const csv = 'ten,diem\n"alpha\nmot",10\nzeta,20\nbeta,20\n'
    const page1 = paginateDelimited(csv, {
      delimiter: ',',
      limit: 2,
      sortBy: 1,
      sortDir: 'desc'
    })
    // Điểm 20 trùng ở dòng 4 (zeta) và dòng 5 (beta): khóa phụ là dòng vật lý tăng dần -> zeta(4) rồi beta(5).
    expect(page1.match_count).toBe(3)
    expect(page1.total_records_including_header).toBe(4)
    expect(page1.rows.map((r) => r.cells)).toEqual([['zeta', '20'], ['beta', '20']])
    expect(page1.rows.map((r) => r.line)).toEqual([4, 5])
    expect(page1.lines).toEqual([1, 4, 5])
    expect(page1.next_page_cursor).toBe('offset:2')
    expect(page1.continuation).toBe('offset:2')
    expect(page1.truncated).toBe(true)

    const page2 = paginateDelimited(csv, {
      delimiter: ',',
      cursor: page1.next_page_cursor,
      limit: 2,
      sortBy: 1,
      sortDir: 'desc'
    })
    expect(page2.rows.map((r) => r.cells)).toEqual([['alpha\nmot', '10']])
    expect(page2.rows[0]?.line).toBe(2)
    expect(page2.rows[0]?.endLine).toBe(3)
    expect(page2.next_page_cursor).toBeNull()
    expect(page2.continuation).toBeNull()
    expect(page2.truncated).toBe(false)
  })

  it('giới hạn byte ô (kể cả ô đầu tiên quá dài) và chặn sort/filter với mã column-evaluation', () => {
    const hugeFirstCell = 'Á'.repeat(30) // 60 bytes UTF-8
    const csv = `colA,colB\n"${hugeFirstCell}",ok\nngan,hi\n`
    const res = paginateDelimited(csv, {
      delimiter: ',',
      maxCellBytes: 12,
      sortBy: 0,
      sortDir: 'asc'
    })
    expect(res.byte_truncated).toBe(true)
    expect(res.truncated_columns).toEqual([0])
    expect(res.readable_columns).toEqual([1])
    expect(res.error_code).toBe('column-evaluation')
    expect(res.rows[0]?.truncatedCells).toEqual([true, false])
    expect(res.rows[0]?.cellByteLengths).toEqual([60, 2])
    expect(Buffer.byteLength(res.rows[0]?.cells[0] ?? '', 'utf8')).toBeLessThanOrEqual(12)
    // Không sắp xếp theo cột 0 bị cắt: giữ nguyên thứ tự gốc.
    expect(res.rows.map((r) => r.line)).toEqual([2, 3])
  })

  it('giới hạn tổng byte của trang (maxPageBytes) vẫn trả ít nhất 1 hàng và trả cursor trang tiếp', () => {
    const csv = 'a,b\n11111,22222\n33333,44444\n55555,66666\n'
    const page1 = paginateDelimited(csv, { delimiter: ',', maxPageBytes: 14, limit: 10 })
    expect(page1.rows).toHaveLength(1)
    expect(page1.byte_truncated).toBe(true)
    expect(page1.next_page_cursor).toBe('offset:1')

    const page2 = paginateDelimited(csv, { delimiter: ',', cursor: page1.next_page_cursor, maxPageBytes: 14, limit: 10 })
    expect(page2.rows.map((r) => r.cells)).toEqual([['33333', '44444']])
    expect(page2.next_page_cursor).toBe('offset:2')
  })
})
