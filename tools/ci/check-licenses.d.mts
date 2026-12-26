export declare const PACKAGED_PYTHON_EXTRAS: readonly string[]

export interface LicenseEvaluation {
  allowed: boolean
  reasons: string[]
}

export interface PythonMetadata {
  name: string
  version: string
  licenseExpression: string
  license: string
  classifiers: string[]
}

export interface PythonLicenseCheckResult extends LicenseEvaluation {
  declared: string
}

export interface ScannedPackage {
  name: string
  version: string
  license: string
}

export interface LicenseViolation extends ScannedPackage {
  ecosystem: 'python' | 'desktop'
  reasons: string[]
}

export declare function normalizePythonName(name: string): string
export declare function evaluateLicenseExpression(raw: string): LicenseEvaluation
export declare function parsePythonMetadata(content: string): PythonMetadata
export declare function checkPythonPackageMetadata(meta: PythonMetadata): PythonLicenseCheckResult
export declare function resolvePythonRuntimeNames(uvLockPath: string): Set<string> | null
export declare function scanPythonLicenses(repoRoot: string): { scanned: ScannedPackage[]; violations: LicenseViolation[] }
export declare function scanDesktopLicenses(repoRoot: string): { scanned: ScannedPackage[]; violations: LicenseViolation[] }
export declare function runLicenseCheck(opts?: {
  repoRoot?: string
  skipPython?: boolean
  skipDesktop?: boolean
}): {
  ok: boolean
  pythonCount: number
  desktopCount: number
  violations: LicenseViolation[]
}
