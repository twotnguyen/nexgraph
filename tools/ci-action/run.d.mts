/** Khai báo kiểu cho run.mjs (action không dùng TypeScript; test desktop import qua đường này). */

export const COMMENT_MARKER: string

export interface CiActionSection {
  heading: string
  body: string
}

export interface CiActionCommentInput {
  title?: string
  sections?: CiActionSection[]
  marker?: string
}

export interface PostOrUpdateCommentInput {
  apiBase: string
  repo: string
  prNumber: number
  token: string
  body: string
  fetchFn?: typeof fetch
  marker?: string
}

export interface PostOrUpdateCommentResult {
  action: 'updated' | 'created'
  id: number
}

export function isValidBaseRef(ref: string): boolean
export function changedFiles(baseRef: string, cwd?: string): Promise<string[]>
export function composeComment(input?: CiActionCommentInput): string
export function postOrUpdateComment(input: PostOrUpdateCommentInput): Promise<PostOrUpdateCommentResult>
export function runCli(
  args: string[],
  opts?: { cliBin?: string; cliDir?: string; cwd?: string; timeoutMs?: number; env?: Record<string, string | undefined> }
): Promise<{ stdout: string; stderr: string; code: number | null }>
export function main(env?: Record<string, string | undefined>, cwd?: string): Promise<number>
