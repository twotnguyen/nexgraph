import { useSyncExternalStore } from 'react'
import { tr } from '../../i18n/strings'

export type Persona = 'overview' | 'learn' | 'deep'

const STORAGE_KEY = 'nexgraph:persona'

const OVERVIEW_KINDS = new Set([
  'repository',
  'package',
  'directory',
  'file',
  'module',
  'class',
  'screen',
  'route',
  'table',
  'document',
  'concept'
])

const LEARN_HIDDEN_KINDS = new Set(['variable', 'type', 'test', 'resource', 'config_key'])

function readStoredPersona(): Persona {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (raw === 'overview' || raw === 'learn' || raw === 'deep') return raw
  } catch {
    // Bỏ qua khi storage không khả dụng (jsdom/sandbox)
  }
  return 'deep'
}

let currentPersona: Persona = readStoredPersona()
const listeners = new Set<() => void>()

export function getPersona(): Persona {
  return currentPersona
}

export function setPersona(next: Persona): void {
  if (currentPersona === next) return
  currentPersona = next
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, next)
  } catch {
    // Bỏ qua khi storage không khả dụng
  }
  for (const fn of listeners) fn()
}

export function subscribePersona(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function usePersona(): Persona {
  return useSyncExternalStore(subscribePersona, getPersona, getPersona)
}

/** Kiểm tra một loại nút đồ thị có nên hiển thị ở chế độ Persona hiện tại hay không. */
export function matchesPersonaKind(kind: string, persona: Persona): boolean {
  if (persona === 'deep') return true
  if (persona === 'overview') return OVERVIEW_KINDS.has(kind)
  return !LEARN_HIDDEN_KINDS.has(kind)
}

/** Kiểm tra một bước Tour có phù hợp với Persona hiện tại hay không. */
export function matchesPersonaTourKind(kind: 'entry' | 'flow' | 'community' | 'hub' | 'tests', persona: Persona): boolean {
  if (persona === 'deep') return true
  if (persona === 'overview') return kind === 'entry' || kind === 'community' || kind === 'hub'
  return kind !== 'tests'
}

export function personaLabel(persona: Persona): string {
  if (persona === 'overview') return tr('Tổng quan')
  if (persona === 'learn') return tr('Học mã')
  return tr('Chuyên sâu')
}

export function personaDescription(persona: Persona): string {
  if (persona === 'overview') return tr('Chỉ hiện khối, tệp, lớp và tuyến chính để nắm kiến trúc nhanh')
  if (persona === 'learn') return tr('Hiện thêm hàm, phương thức và luồng chính, ẩn biến/kiểu phụ')
  return tr('Hiện đầy đủ mọi symbol, biến, kiểu và bài kiểm thử')
}

export const PERSONAS: readonly Persona[] = ['overview', 'learn', 'deep']
