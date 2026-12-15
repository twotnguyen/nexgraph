// S7: kiểu tuple của `useDbData` phải bắt lỗi thiếu/đảo tham số ngay ở nơi gọi.
// Không gọi hook lúc chạy — chỉ để TypeScript kiểm biên dịch (tsconfig.test.json).
import { describe, expect, it } from 'vitest'
import { useDbData } from './useDbData'

function typeChecks(): void {
  // Hợp lệ: lệnh không tham số, CRUD, DFD và accessFlow.
  useDbData('accessFlows', 'p1', 0)
  useDbData('conceptual', 'p1', 0)
  useDbData('crudMatrix', 'p1', 0, 'function')
  useDbData('dfd', 'p1', 0)
  useDbData('dfd', 'p1', 0, 2, 'proc:x')
  useDbData('accessFlow', 'p1', 0, 7, true)
  // @ts-expect-error thiếu flowId của accessFlow
  useDbData('accessFlow', 'p1', 0)
  // @ts-expect-error đảo kiểu tham số: processId (string) đứng trước level (0|1|2)
  useDbData('dfd', 'p1', 0, 'proc:x', 2)
  // @ts-expect-error flowId phải là number, không phải chuỗi
  useDbData('accessFlow', 'p1', 0, 'flow-7')
}

describe('useDbData kiểu tuple theo lệnh (S7)', () => {
  it('các ca sai bị TypeScript từ chối, ca đúng vẫn biên dịch', () => {
    expect(typeChecks).toBeTypeOf('function')
  })
})
