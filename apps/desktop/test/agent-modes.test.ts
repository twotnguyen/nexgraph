import { describe, expect, it } from 'vitest'
import { modeInstruction } from '../src/main/features/agent/skill'

describe('chỉ dẫn theo chế độ', () => {
  it('AI-03: chế độ Kế hoạch yêu cầu nêu tệp và kiểm thử dự kiến', () => {
    expect(modeInstruction('plan')).toBe('Hãy lập kế hoạch cụ thể, nêu tệp và kiểm thử dự kiến. Chỉ đọc và phân tích trong lượt này.')
  })

  it('AI-03: Hỏi và Sửa không kèm chỉ dẫn lập kế hoạch', () => {
    expect(modeInstruction('ask')).toBe('')
    expect(modeInstruction('edit')).toBe('')
  })
})
