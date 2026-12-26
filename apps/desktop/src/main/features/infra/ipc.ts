import type { InfraConfigData } from '@nexgraph/contracts/m2-views'
import type { EnvVarRef, InfraDeploymentView } from '@nexgraph/contracts/m3-analysis'
import type { IpcContext } from '../../platform/ipc-context'
import { UserError } from '../../platform/user-error'

function assertProjectId(pid: unknown): string {
  if (
    typeof pid !== 'string' ||
    !pid.trim() ||
    pid.length > 128 ||
    pid.includes('/') ||
    pid.includes('\\') ||
    pid.includes('..') ||
    pid.includes('\0')
  ) {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
  return pid
}

function parseLang(lang: unknown): 'vi' | 'en' {
  if (lang === undefined || lang === null || lang === 'vi') return 'vi'
  if (lang === 'en') return 'en'
  throw new UserError('bad_param', 'Ngôn ngữ không hợp lệ.')
}

function parseInfraView(view: unknown): 'config' | 'deployment' | undefined {
  if (view === undefined || view === null) return undefined
  if (view === 'config' || view === 'deployment') return view
  throw new UserError('bad_param', 'Chế độ xem hạ tầng không hợp lệ.')
}

function isRawDotEnvPath(sourceFile: string): boolean {
  const base = sourceFile.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  if (!base.startsWith('.env')) return false
  return base !== '.env.example' && base !== '.env.sample' && base !== '.env.template'
}

function sanitizeEnvRefs(rawRefs: unknown): EnvVarRef[] | undefined {
  if (!Array.isArray(rawRefs)) return undefined
  return rawRefs
    .filter((ref): ref is EnvVarRef => Boolean(ref && typeof ref === 'object' && typeof (ref as EnvVarRef).source_file === 'string' && !isRawDotEnvPath((ref as EnvVarRef).source_file)))
    .map((ref) => ({
      key: String(ref.key ?? ''),
      source_file: String(ref.source_file ?? ''),
      line: typeof ref.line === 'number' ? ref.line : null,
      source_kind: String(ref.source_kind ?? 'code'),
      defined_in_example: Boolean(ref.defined_in_example),
      value_redacted: true as const
    }))
}

function sanitizeInfraPayload(
  data: InfraConfigData & Partial<Omit<InfraDeploymentView, 'security_note'>>
): InfraConfigData & Partial<Omit<InfraDeploymentView, 'security_note'>> {
  const envVars = Array.isArray(data.env_vars)
    ? data.env_vars.map((ev) => ({
        key: ev.key,
        defined_in_example: Boolean(ev.defined_in_example),
        ...(ev.example_files ? { example_files: ev.example_files.filter((f) => typeof f === 'string' && !isRawDotEnvPath(f)) } : {}),
        ...(ev.defined_in_infra ? { defined_in_infra: ev.defined_in_infra.filter((f) => typeof f === 'string' && !isRawDotEnvPath(f)) } : {}),
        ...(ev.declared_in_infra ? { declared_in_infra: ev.declared_in_infra.filter((f) => typeof f === 'string' && !isRawDotEnvPath(f)) } : {}),
        used_in: Array.isArray(ev.used_in)
          ? ev.used_in.filter((u) => u && typeof u.file === 'string' && !isRawDotEnvPath(u.file))
          : [],
        missing_in_example: Boolean(ev.missing_in_example),
        ...(ev.confidence ? { confidence: ev.confidence } : {})
      }))
    : undefined

  const envRefs = sanitizeEnvRefs(data.env_refs)

  return {
    ...data,
    ...(envVars !== undefined ? { env_vars: envVars } : {}),
    ...(envRefs !== undefined ? { env_refs: envRefs } : {})
  }
}

/** Kênh IPC cho Hạ tầng & Cấu hình (M2 & M3 E05). */
export function registerInfraIpc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx
  onTrusted('infra:get', async (pid: string, langOrOpts?: unknown) => {
    const safePid = assertProjectId(pid)
    if (langOrOpts !== undefined && langOrOpts !== null && typeof langOrOpts === 'object') {
      if (Array.isArray(langOrOpts)) throw new UserError('bad_param', 'Tuỳ chọn hạ tầng không hợp lệ.')
      const rec = langOrOpts as Record<string, unknown>
      const safeLang = parseLang(rec.lang)
      const view = parseInfraView(rec.view)
      const data = await api().getInfraConfig(safePid, { lang: safeLang, ...(view ? { view } : {}) })
      return sanitizeInfraPayload(data)
    }
    const safeLang = parseLang(langOrOpts)
    const data = await api().getInfraConfig(safePid, safeLang)
    return sanitizeInfraPayload(data)
  })
}
