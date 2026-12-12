import { describe, expect, it } from 'vitest'
import { ABSTAIN_RULE, modeInstruction } from '../src/main/features/agent/skill'

describe('chỉ dẫn theo chế độ', () => {
  it('AI-03: chế độ Kế hoạch yêu cầu nêu tệp và kiểm thử dự kiến', () => {
    expect(modeInstruction('plan')).toBe('Hãy lập kế hoạch cụ thể, nêu tệp và kiểm thử dự kiến. Chỉ đọc và phân tích trong lượt này.')
  })

  it('W1.1: chế độ Hỏi mang quy tắc Abstain cứng, chế độ Sửa để trống và cả hai không kèm chỉ dẫn lập kế hoạch', () => {
    const ask = modeInstruction('ask')
    expect(ask).toContain(ABSTAIN_RULE)
    expect(ask).toContain('không đủ bằng chứng')
    expect(ask).toContain('liệt kê')
    expect(ask).not.toContain('lập kế hoạch')
    expect(modeInstruction('edit')).toBe('')
  })
})
