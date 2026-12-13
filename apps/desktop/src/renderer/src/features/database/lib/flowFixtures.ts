import type {
  DbAccessFlowDetail,
  DbAccessFlowList,
  DbAccessFlowSummary,
  DbDfd,
  DbFlowTable,
  DbSequenceLifeline,
  DbSequenceMessage
} from '@nexgraph/contracts/db-types'

/** Dữ liệu mẫu dùng chung cho kiểm thử Luồng truy cập dữ liệu và DFD (khớp hình dạng engine trả về). */
export function flowTable(name: string, schema = 'public'): DbFlowTable {
  return { id: `db:${schema}.${name}`, label: name, full_name: `${schema}.${name}`, schema, kind: 'table' }
}

export function flowSummary(id: number, name: string, tables: string[], over: Partial<DbAccessFlowSummary> = {}): DbAccessFlowSummary {
  return {
    id,
    name,
    kind: 'route',
    detail: null,
    file: `src/${name}.py`,
    line: 3,
    block: null,
    steps: 4,
    access_steps: 1,
    tables: tables.map((t) => `db:public.${t}`),
    reads: 1,
    writes: 0,
    criticality: 0.5,
    truncated: false,
    ...over
  }
}

export function flowList(flows: DbAccessFlowSummary[], over: Partial<DbAccessFlowList> = {}): DbAccessFlowList {
  const touched = [...new Set(flows.flatMap((f) => f.tables))]
  return {
    status: flows.length > 0 ? 'ready' : 'empty',
    reason: flows.length > 0 ? null : 'no_flows',
    flows,
    tables: touched.map((id) => flowTable(id.replace('db:public.', ''))),
    truncated: false,
    stats: {
      flows_total: flows.length,
      flows_with_access: flows.length,
      tables: touched.length,
      tables_touched: touched.length,
      by_kind: { route: flows.filter((f) => f.kind === 'route').length, cli: 0, event: 0, main: 0, root: 0 }
    },
    ...over
  }
}

export function message(index: number, over: Partial<DbSequenceMessage>): DbSequenceMessage {
  return {
    index,
    kind: 'call',
    from: 'L0',
    to: 'L1',
    label: 'step()',
    table: null,
    table_label: null,
    ops: [],
    file: 'src/a.py',
    line: 10,
    collapsed: 0,
    confidence: null,
    weak: false,
    ...over
  }
}

/** Luồng `place_order`: app → service → repo, tạo `orders` và sửa `customers` (hai lifeline CSDL, đúng 5 lifeline). */
export function placeOrderDetail(over: Partial<DbAccessFlowDetail> = {}): DbAccessFlowDetail {
  const lifelines: DbSequenceLifeline[] = [
    { id: 'L0', kind: 'code', label: 'app', file: 'src/app.py' },
    { id: 'L1', kind: 'code', label: 'service', file: 'src/service.py' },
    { id: 'L2', kind: 'code', label: 'repo', file: 'src/repo.py' },
    { id: 'T:db:public.orders', kind: 'db', label: 'orders', file: null, tables: ['db:public.orders'] },
    { id: 'T:db:public.customers', kind: 'db', label: 'customers', file: null, tables: ['db:public.customers'] }
  ]
  const messages: DbSequenceMessage[] = [
    message(0, { from: 'L0', to: 'L1', label: 'place_order_service()', file: 'src/app.py', line: 10 }),
    message(1, { from: 'L1', to: 'L2', label: 'insert_order()', file: 'src/service.py', line: 5 }),
    message(2, {
      kind: 'write',
      from: 'L2',
      to: 'T:db:public.orders',
      label: '',
      table: 'db:public.orders',
      table_label: 'orders',
      ops: ['C'],
      file: 'src/repo.py',
      line: 2,
      confidence: 'INFERRED'
    }),
    message(3, { from: 'L1', to: 'L2', label: 'bump_customer()', file: 'src/service.py', line: 6 }),
    message(4, {
      kind: 'write',
      from: 'L2',
      to: 'T:db:public.customers',
      label: '',
      table: 'db:public.customers',
      table_label: 'customers',
      ops: ['U'],
      file: 'src/repo.py',
      line: 6,
      confidence: 'INFERRED'
    })
  ]
  return {
    flow: flowSummary(2, 'place_order', ['orders', 'customers'], { reads: 0, writes: 2, access_steps: 2, steps: 4 }),
    lifelines,
    messages,
    compact: true,
    truncated: false,
    stats: { messages_total: 5, messages_shown: 5, messages_hidden: 0, lifelines_shown: 5, tables: 2, steps_total: 4, access_steps: 2 },
    ...over
  }
}

/** DFD mẫu: một tác nhân (route), hai tiến trình, ba kho; `orders` vừa đọc vừa ghi. */
export function sampleDfd(over: Partial<DbDfd> = {}): DbDfd {
  const stores = [flowTable('orders'), flowTable('customers'), flowTable('audit_log')]
  return {
    status: 'ready',
    reason: null,
    externals: [
      { id: 'ext:route', kind: 'route', flows: 3, inferred: true },
      { id: 'ext:cli', kind: 'cli', flows: 1, inferred: true }
    ],
    processes: [
      { id: 'proc:block:api', label: 'api', source: 'block', flows: 3, tables: 2, kinds: ['route'] },
      { id: 'proc:dir:jobs', label: 'jobs', source: 'directory', flows: 1, tables: 1, kinds: ['cli'] }
    ],
    stores,
    entries: [
      { from: 'ext:route', to: 'proc:block:api', flows: 3 },
      { from: 'ext:cli', to: 'proc:dir:jobs', flows: 1 }
    ],
    flows: [
      { id: 'proc:block:api>db:public.orders:write', process: 'proc:block:api', store: 'db:public.orders', direction: 'write', flows: 1, ops: ['C'], ref_count: 1, refs: [{ file: 'src/repo.py', line: 2 }], weak: false },
      { id: 'proc:block:api>db:public.orders:read', process: 'proc:block:api', store: 'db:public.orders', direction: 'read', flows: 2, ops: ['R'], ref_count: 2, refs: [{ file: 'src/repo.py', line: 10 }], weak: false },
      { id: 'proc:block:api>db:public.customers:write', process: 'proc:block:api', store: 'db:public.customers', direction: 'write', flows: 1, ops: ['U'], ref_count: 1, refs: [{ file: 'src/repo.py', line: 6 }], weak: true },
      { id: 'proc:dir:jobs>db:public.audit_log:write', process: 'proc:dir:jobs', store: 'db:public.audit_log', direction: 'write', flows: 1, ops: ['W'], ref_count: 1, refs: [{ file: 'jobs/purge.py', line: 4 }], weak: false }
    ],
    stats: { flows_total: 5, flows_with_access: 4, flows_in_block: 3, processes: 2, stores: 3, externals: 2 },
    ...over
  }
}
