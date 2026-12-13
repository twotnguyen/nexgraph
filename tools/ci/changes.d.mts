export type CiNeeds = { engine: 'full' | 'docs' | 'skip'; desktop: boolean; package: boolean }
export const ALL: Readonly<CiNeeds>
export function classify(files: string[] | null | undefined): CiNeeds
export function summarize(result: CiNeeds, pkgRuns?: boolean): string
export function packageRuns(event?: string, ref?: string): boolean
export function pickMode(
  event?: string,
  opts?: { hasFiles?: boolean; overLimit?: boolean; hasBase?: boolean }
): 'files' | 'base' | 'all'
export function splitNul(text: string | null | undefined): string[]
export function unknownFiles(files: string[] | null | undefined): string[]
export function gitDiffFromBase(base: string, cwd?: string): { files: string[]; ok: boolean; error?: string }
