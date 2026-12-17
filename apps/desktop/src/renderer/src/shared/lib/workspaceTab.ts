/** Các thẻ nhìn của không gian làm việc. Ở `shared/` vì biểu tượng (`shared/ui/icons.tsx`) tô màu theo thẻ (ADR 0026 pha 3b). */
export type WorkspaceTab =
  | 'overview'
  | 'arch'
  | 'pages'
  | 'api'
  | 'map'
  | 'flows'
  | 'database'
  | 'graph'
  | 'tree'
  | 'report'
  | 'upgrades'
