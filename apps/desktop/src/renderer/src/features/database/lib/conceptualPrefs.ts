/** Tuỳ chọn hiển thị của ERD khái niệm, nhớ theo máy. */
export type ConceptualNotation = 'default' | 'chen'

const NOTATION_KEY = 'nexgraph.db.conceptualNotation'
const AUDIT_KEY = 'nexgraph.db.conceptualAudit'

function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* bỏ qua lỗi storage */
  }
}

export const readConceptualNotation = (): ConceptualNotation => (read(NOTATION_KEY) === 'chen' ? 'chen' : 'default')
export const storeConceptualNotation = (value: ConceptualNotation): void => write(NOTATION_KEY, value)
export const readShowAudit = (): boolean => read(AUDIT_KEY) === '1'
export const storeShowAudit = (value: boolean): void => write(AUDIT_KEY, value ? '1' : '0')
