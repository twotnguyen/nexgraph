export const NATIVE_LIBRARY_EXT: RegExp
export const GPL_NATIVE_NAME: RegExp
export const AVCODEC_NAME: RegExp
export function readAvcodecLicense(file: string): string | null
export function isGplLicenseDeclaration(declaration: string): boolean
export interface NativeLicenseFinding { file: string; code: string; detail?: string }
export interface NativeLicenseScan { files: number; avcodec: { file: string; license: string }[]; findings: NativeLicenseFinding[] }
export function scanNativeLicenses(root: string, options?: { requireAvcodec?: boolean }): NativeLicenseScan
export function assertCleanNativeLicenses(root: string): NativeLicenseScan
