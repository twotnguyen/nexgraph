export const REQUIRED_LICENSE_FILES: readonly string[]
export const REQUIRED_LICENSE_NOTICES: readonly { label: string; marker: string }[]
export function resourcesDir(appDir: string, platform?: NodeJS.Platform): string
export function missingLicenseFiles(appDir: string, platform?: NodeJS.Platform): string[]
export function assertLicenseFiles(appDir: string, platform?: NodeJS.Platform): void
export function missingLicenseNotices(appDir: string, platform?: NodeJS.Platform): string[]
export function assertLicenseNotices(appDir: string, platform?: NodeJS.Platform): void
