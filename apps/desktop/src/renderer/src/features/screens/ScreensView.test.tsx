// @vitest-environment jsdom
import type {
  ComponentTreeData,
  ScreensBundleData,
  ScreensStoryboardData,
  StateManagementData,
  UserJourneysData
} from '@nexgraph/contracts/m3-screens'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { ScreensView } from './ScreensView'
import { buildScreensCsv, buildScreensMarkdown, buildScreensMermaid, buildScreensSvg } from './screensExport'
import { computeTreemapTiles, layoutScreenNodes, navTriggerLabel } from './screensModel'

beforeAll(() => {
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal(
    'DOMMatrixReadOnly',
    class {
      m22 = 1
    }
  )
})

function sampleStoryboard(): ScreensStoryboardData {
  return {
    screens: [
      {
        id: 'scr:home',
        name: 'HomeScreen',
        route: '/home',
        framework: 'React Router',
        params: ['tab'],
        apis_called: [{ id: 'api:featured', method: 'GET', path: '/api/tours/featured' }],
        states_used: ['useAuthStore', 'useCartStore'],
        file: 'src/pages/HomeScreen.tsx',
        line: 14,
        confidence: 'EXTRACTED'
      },
      {
        id: 'scr:detail',
        name: 'TourDetailScreen',
        route: '/tours/:id',
        framework: 'Next.js',
        params: ['id'],
        apis_called: ['GET /api/tours/:id'],
        states_used: ['useBookingStore'],
        file: 'src/pages/TourDetailScreen.tsx',
        line: 22,
        confidence: 'INFERRED'
      }
    ],
    edges: [
      {
        id: 'nav:home-detail',
        source: 'scr:home',
        target: 'scr:detail',
        label: 'onSelectTour',
        confidence: 'EXTRACTED'
      }
    ],
    frameworks: ['React Router', 'Next.js'],
    confidence: 'EXTRACTED'
  }
}

function sampleComponents(): ComponentTreeData {
  return {
    tree: [
      {
        id: 'comp:app',
        name: 'AppShell',
        kind: 'layout',
        file: 'src/components/AppShell.tsx',
        line: 8,
        self_loc: 40,
        usages: 1,
        props: ['children', 'theme'],
        children: [
          {
            id: 'comp:hero',
            name: 'HeroBanner',
            kind: 'widget',
            file: 'src/components/HeroBanner.tsx',
            line: 12,
            loc: 240,
            usages: 3,
            props: ['title', 'ctaLabel']
          },
          {
            id: 'comp:card',
            name: 'TourCard',
            kind: 'widget',
            file: 'src/components/TourCard.tsx',
            line: 5,
            loc: 120,
            usages: 9,
            props: ['tour', 'onBook']
          }
        ]
      }
    ],
    total_loc: 400,
    total_components: 3,
    confidence: 'EXTRACTED'
  }
}

function sampleState(): StateManagementData {
  return {
    stores: [
      {
        id: 'store:booking',
        name: 'useBookingStore',
        framework: 'Zustand',
        kind: 'store',
        file: 'src/stores/bookingStore.ts',
        line: 6,
        fields: ['selectedTour', 'guestCount'],
        actions: ['submitBooking', 'resetDraft'],
        readers: [
          { id: 'r1', label: 'TourDetailScreen', file: 'src/pages/TourDetailScreen.tsx', line: 31 }
        ],
        writers: [
          { id: 'w1', label: 'BookingForm.handleSubmit', file: 'src/components/BookingForm.tsx', line: 48 }
        ],
        confidence: 'EXTRACTED'
      }
    ],
    event_flows: [
      {
        id: 'ef:book',
        label: 'Đặt tour du lịch',
        trigger: 'Bấm nút Đặt ngay',
        handler: 'handleBookClick',
        state_store: 'bookingStore',
        state_mutation: 'setSubmitting(true)',
        api_call: 'POST /api/bookings',
        rerender_target: 'BookingConfirmationBanner',
        file: 'src/components/BookingForm.tsx',
        line: 52,
        confidence: 'INFERRED'
      }
    ],
    confidence: 'EXTRACTED'
  }
}

function sampleJourneys(): UserJourneysData {
  return {
    journeys: [
      {
        id: 'j:checkout',
        name: 'Khách hàng đặt tour mới',
        screen_id: 'scr:detail',
        screen_name: 'TourDetailScreen',
        framework: 'React Router',
        steps: [
          { order: 1, kind: 'screen', label: 'TourDetailScreen', file: 'src/pages/TourDetailScreen.tsx', line: 22 },
          { order: 2, kind: 'action', label: 'submitBooking()', file: 'src/components/BookingForm.tsx', line: 48 },
          { order: 3, kind: 'api', method: 'POST', label: 'POST /api/bookings', path: '/api/bookings', file: 'src/api/bookings.ts', line: 19 },
          { order: 4, kind: 'db', label: 'bookings', table: 'bookings', file: 'prisma/schema.prisma', line: 85 }
        ],
        apis: ['POST /api/bookings'],
        tables: ['bookings'],
        confidence: 'EXTRACTED'
      }
    ],
    confidence: 'EXTRACTED'
  }
}

function sampleBundle(over: Partial<ScreensBundleData> = {}): ScreensBundleData {
  return {
    storyboard: sampleStoryboard(),
    components: sampleComponents(),
    state: sampleState(),
    journeys: sampleJourneys(),
    evidence: [{ file: 'src/router.tsx', line: 11, label: 'Routes config', confidence: 'EXTRACTED' }],
    confidence: 'EXTRACTED',
    ...over
  }
}

describe('ScreensView', () => {
  it('hiển thị EmptyStateGuide và danh sách framework hỗ trợ khi không phát hiện màn hình/component/state', async () => {
    const empty: ScreensBundleData = {
      storyboard: { screens: [], edges: [] },
      components: { tree: [], total_loc: 0, total_components: 0 },
      state: { stores: [], event_flows: [] },
      journeys: { journeys: [] }
    }
    const onOpenTab = vi.fn()
    render(<ScreensView projectId="p1" data={empty} onOpenCode={vi.fn()} onOpenTab={onOpenTab} />)

    expect(screen.getByRole('heading', { name: 'Chưa phát hiện màn hình hay cây giao diện' })).toBeInTheDocument()
    expect(screen.getByText('React Router')).toBeInTheDocument()
    expect(screen.getByText('Next.js')).toBeInTheDocument()
    expect(screen.getByText('Vue Router')).toBeInTheDocument()
    expect(screen.getByText('Flutter Navigator / go_router / GetX')).toBeInTheDocument()
    expect(screen.getByText('Android Navigation / Compose')).toBeInTheDocument()
    expect(screen.getByText('SwiftUI NavigationStack')).toBeInTheDocument()

    await userEvent.setup().click(screen.getByRole('button', { name: 'Mở Graph' }))
    expect(onOpenTab).toHaveBeenCalledWith('graph')
  })

  it('hiển thị lỗi và cho phép thử lại khi loader thất bại, đồng thời nạp được từ 4 loader lẻ', async () => {
    const loadStoryboard = vi
      .fn<(pid: string) => Promise<ScreensStoryboardData>>()
      .mockRejectedValueOnce(new Error('lỗi nạp màn hình'))
      .mockResolvedValueOnce(sampleStoryboard())
    const loadComponents = vi.fn(async () => sampleComponents())
    const loadState = vi.fn(async () => sampleState())
    const loadJourneys = vi.fn(async () => sampleJourneys())

    render(
      <ScreensView
        projectId="p1"
        loadStoryboard={loadStoryboard}
        loadComponents={loadComponents}
        loadState={loadState}
        loadJourneys={loadJourneys}
        onOpenCode={vi.fn()}
      />
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('lỗi nạp màn hình')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByRole('article', { name: 'HomeScreen' })).toBeInTheDocument()
  })

  it('Storyboard: lọc theo framework và từ khoá, ẩn attribution React Flow, mở file:line và CrossLinkMenu tới api', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onCrossLink = vi.fn()
    render(
      <div style={{ width: 1000, height: 700 }}>
        <ScreensView projectId="p1" data={sampleBundle()} onOpenCode={onOpenCode} onCrossLink={onCrossLink} />
      </div>
    )

    expect(document.querySelector('.react-flow__attribution')).toBeNull()
    const homeCard = screen.getByRole('article', { name: 'HomeScreen' })
    expect(within(homeCard).getByText('/home')).toBeInTheDocument()
    expect(within(homeCard).getByText(':tab')).toBeInTheDocument()
    expect(within(homeCard).getByText('GET /api/tours/featured')).toBeInTheDocument()
    expect(within(homeCard).getByText('useAuthStore')).toBeInTheDocument()

    // Click file:line on HomeScreen card
    await user.click(within(homeCard).getByRole('button', { name: /src\/pages\/HomeScreen\.tsx:14/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/pages/HomeScreen.tsx', 14)

    // CrossLinkMenu from HomeScreen card to API
    await user.click(within(homeCard).getByRole('button', { name: 'Xem trong' }))
    await user.click(screen.getByRole('menuitem', { name: 'API' }))
    expect(onCrossLink).toHaveBeenCalledWith('api', expect.objectContaining({ id: 'scr:home', kind: 'screen' }))

    // Filter by framework
    await user.selectOptions(screen.getByRole('combobox', { name: /framework/i }), 'Next.js')
    expect(screen.queryByRole('article', { name: 'HomeScreen' })).not.toBeInTheDocument()
    expect(screen.getByRole('article', { name: 'TourDetailScreen' })).toBeInTheDocument()

    // Reset framework and search
    await user.selectOptions(screen.getByRole('combobox', { name: /framework/i }), 'ALL')
    await user.type(screen.getByRole('searchbox'), 'useAuthStore')
    expect(screen.getByRole('article', { name: 'HomeScreen' })).toBeInTheDocument()
    expect(screen.queryByRole('article', { name: 'TourDetailScreen' })).not.toBeInTheDocument()
  })

  it('Cây Component & Treemap: đóng/mở nhánh cây, hiển thị props/usages/LOC và đồng bộ chọn với SVG Treemap', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<ScreensView projectId="p1" data={sampleBundle()} onOpenCode={onOpenCode} />)

    await user.click(screen.getByRole('tab', { name: /Cây Component & Treemap/ }))

    const treeSection = screen.getByRole('region', { name: 'Cây Component & Widget' })
    expect(within(treeSection).getByText('AppShell')).toBeInTheDocument()
    expect(within(treeSection).getByText('HeroBanner')).toBeInTheDocument()
    expect(within(treeSection).getByText('240 LOC')).toBeInTheDocument()
    expect(within(treeSection).getByText('children')).toBeInTheDocument()

    // Collapse AppShell hides HeroBanner in tree
    await user.click(within(treeSection).getByRole('button', { name: /Thu gọn AppShell/ }))
    expect(within(treeSection).queryByText('HeroBanner')).not.toBeInTheDocument()

    // Expand AppShell restores HeroBanner
    await user.click(within(treeSection).getByRole('button', { name: /Mở rộng AppShell/ }))
    expect(within(treeSection).getByText('HeroBanner')).toBeInTheDocument()

    // Click Treemap tile for TourCard and click file:line in detail bar
    const tourTile = screen.getByRole('button', { name: 'TourCard (120 LOC)' })
    await user.click(tourTile)
    const detailBar = screen.getByText(/9 lần dùng/).closest('.screens-treemap-detail') as HTMLElement
    expect(detailBar).toBeTruthy()
    await user.click(within(detailBar).getByRole('button', { name: /src\/components\/TourCard\.tsx:5/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/components/TourCard.tsx', 5)

    // Verify proportional LOC sizing helper
    const tiles = computeTreemapTiles(
      [
        { id: 'a', name: 'Big', loc: 300, usages: 1, props: [], color: '#205eac' },
        { id: 'b', name: 'Small', loc: 100, usages: 1, props: [], color: '#08746d' }
      ],
      640,
      340
    )
    const bigArea = tiles[0].w * tiles[0].h
    const smallArea = tiles[1].w * tiles[1].h
    expect(bigArea / smallArea).toBeCloseTo(3, 1)
  })

  it('State Management: hiển thị readers, writers, actions và chuỗi sự kiện Bấm -> handler -> state -> API -> re-render', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<ScreensView projectId="p1" data={sampleBundle()} onOpenCode={onOpenCode} />)

    await user.click(screen.getByRole('tab', { name: /State Management/ }))

    const storeCard = screen.getByRole('article', { name: 'useBookingStore' })
    expect(within(storeCard).getByText('Zustand')).toBeInTheDocument()
    expect(within(storeCard).getByText('submitBooking')).toBeInTheDocument()
    expect(within(storeCard).getByText('Readers (1)')).toBeInTheDocument()
    expect(within(storeCard).getByText('Writers (1)')).toBeInTheDocument()

    await user.click(within(storeCard).getByRole('button', { name: /src\/components\/BookingForm\.tsx:48/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/components/BookingForm.tsx', 48)

    // Event-flow chain
    expect(screen.getByText('Bấm nút Đặt ngay')).toBeInTheDocument()
    expect(screen.getByText('handleBookClick')).toBeInTheDocument()
    expect(screen.getByText('bookingStore.setSubmitting(true)')).toBeInTheDocument()
    expect(screen.getByText('POST /api/bookings')).toBeInTheDocument()
    expect(screen.getByText('BookingConfirmationBanner')).toBeInTheDocument()
  })

  it('Luồng người dùng: hiển thị chuỗi Screen -> Action -> API -> DB Table, mở mã và điều hướng chéo', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onCrossLink = vi.fn()
    render(<ScreensView projectId="p1" data={sampleBundle()} onOpenCode={onOpenCode} onCrossLink={onCrossLink} />)

    await user.click(screen.getByRole('tab', { name: /Luồng người dùng/ }))

    const journeyCard = screen.getByRole('article', { name: 'Khách hàng đặt tour mới' })
    expect(within(journeyCard).getByText('POST /api/bookings')).toBeInTheDocument()
    expect(within(journeyCard).getByText('bookings')).toBeInTheDocument()

    await user.click(within(journeyCard).getByRole('button', { name: /prisma\/schema\.prisma:85/ }))
    expect(onOpenCode).toHaveBeenCalledWith('prisma/schema.prisma', 85)

    await user.click(within(journeyCard).getByRole('button', { name: 'Xem trong' }))
    await user.click(screen.getByRole('menuitem', { name: 'DB' }))
    expect(onCrossLink).toHaveBeenCalledWith('database', expect.objectContaining({ id: 'j:checkout', kind: 'journey' }))
  })

  it('hỗ trợ Hỏi Nex, Nhờ Nex vẽ, Ghim vào Báo cáo, Xuất (Mermaid/Markdown/CSV/SVG/PNG) và EvidenceDrawer', async () => {
    const user = userEvent.setup()
    const onAskNex = vi.fn()
    const onAskDraw = vi.fn()
    const onPinReport = vi.fn()
    const onExport = vi.fn()
    const onOpenCode = vi.fn()
    const bundle = sampleBundle()

    render(
      <ScreensView
        projectId="p1"
        data={bundle}
        onOpenCode={onOpenCode}
        onAskNex={onAskNex}
        onAskDraw={onAskDraw}
        onPinReport={onPinReport}
        onExport={onExport}
      />
    )

    await user.click(screen.getByRole('button', { name: /Hỏi Nex/ }))
    expect(onAskNex).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'screens' }))

    await user.click(screen.getByRole('button', { name: /Nhờ Nex vẽ/ }))
    expect(onAskDraw).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'screens' }))

    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    await waitFor(() =>
      expect(onPinReport).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'screens', kind: 'diagram' }))
    )

    // Export all supported formats
    for (const labelRe of [/Mermaid/, /Markdown/, /CSV/, /SVG/, /PNG/]) {
      await user.click(screen.getByRole('button', { name: 'Xuất' }))
      await user.click(screen.getByRole('menuitem', { name: labelRe }))
    }
    expect(onExport).toHaveBeenCalledWith('mermaid', bundle)
    expect(onExport).toHaveBeenCalledWith('markdown', bundle)
    expect(onExport).toHaveBeenCalledWith('csv', bundle)
    expect(onExport).toHaveBeenCalledWith('svg', bundle)
    expect(onExport).toHaveBeenCalledWith('png', bundle)

    // EvidenceDrawer
    await user.click(screen.getByRole('button', { name: /Bằng chứng mã nguồn/ }))
    await user.click(screen.getByRole('button', { name: /src\/router\.tsx:11/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/router.tsx', 11, undefined)

    // Pure export builders
    expect(buildScreensMermaid(bundle)).toContain('flowchart LR')
    expect(buildScreensMermaid(bundle)).toContain('onSelectTour')
    expect(buildScreensMarkdown(bundle)).toContain('HomeScreen')
    expect(buildScreensCsv(bundle)).toContain('useBookingStore')
    expect(buildScreensSvg(bundle)).toContain('<svg')
  })

  it('hỗ trợ bước navigate/handler trong Luồng người dùng và giữ component cha trong Treemap khi chỉ có loc', async () => {
    const user = userEvent.setup()
    const bundle: ScreensBundleData = {
      storyboard: { screens: [], edges: [] },
      components: {
        tree: [
          {
            id: 'comp:layout',
            name: 'RootLayout',
            kind: 'layout',
            loc: 55,
            children: [
              { id: 'comp:nav', name: 'NavBar', kind: 'widget', loc: 120 }
            ]
          },
          {
            id: 'comp:shell',
            name: 'DetailShell',
            kind: 'screen',
            loc: 150,
            self_loc: 0,
            children: [
              { id: 'comp:body', name: 'DetailBody', kind: 'widget', loc: 90 }
            ]
          }
        ],
        total_components: 4,
        total_loc: 325
      },
      state: { stores: [], event_flows: [] },
      journeys: {
        journeys: [
          {
            id: 'j:nav-handler',
            name: 'Home -> Detail -> createOrder',
            steps: [
              { order: 1, kind: 'screen', label: 'HomeScreen' },
              { order: 2, kind: 'navigate', label: 'DetailScreen' },
              { order: 3, kind: 'api', method: 'POST', label: 'POST /orders' },
              { order: 4, kind: 'handler', label: 'OrdersController.createOrder' },
              { order: 5, kind: 'db', label: 'orders' }
            ]
          }
        ]
      }
    }

    render(<ScreensView projectId="p1" initialSubView="components" data={bundle} onOpenCode={vi.fn()} />)

    // Both parent components appear in Treemap alongside their children
    expect(screen.getByRole('button', { name: 'RootLayout (55 LOC)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'NavBar (120 LOC)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'DetailShell (60 LOC)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'DetailBody (90 LOC)' })).toBeInTheDocument()

    // Switch to User Journeys and verify navigate + handler step labels & classes
    await user.click(screen.getByRole('tab', { name: /Luồng người dùng/ }))
    const journeyCard = screen.getByRole('article', { name: 'Home -> Detail -> createOrder' })
    const navLabel = within(journeyCard).getByText('Điều hướng')
    const handlerLabel = within(journeyCard).getByText('Xử lý')
    expect(navLabel.closest('.screens-journey-step')).toHaveClass('is-navigate')
    expect(handlerLabel.closest('.screens-journey-step')).toHaveClass('is-handler')
  })
})

describe('layoutScreenNodes', () => {
  it('bẻ tầng đông thành cột con tối đa 8 hàng và chỉ gắn nhãn cạnh đang chọn', () => {
    const screens = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, name: `S${i}`, framework: 'react' }))
    const edges = [
      { id: 'e1', source: 's0', target: 's1', trigger: 'ui.react_router.link' },
      { id: 'e2', source: 's2', target: 's3', trigger: 'ui.react_router.navigate' }
    ]
    const { nodes, edges: flow } = layoutScreenNodes(screens as never, edges as never, 's0')
    const maxRows = Math.max(...nodes.map((n) => n.position.y)) / (88 + 34) + 1
    expect(maxRows).toBeLessThanOrEqual(8)
    expect(new Set(nodes.map((n) => `${n.position.x},${n.position.y}`)).size).toBe(nodes.length)
    expect(flow.find((e) => e.source === 's0')?.label).toBe('link')
    expect(flow.find((e) => e.source === 's2')?.label).toBeUndefined()
  })

  it('rút gọn trigger kỹ thuật, giữ nguyên nhãn người viết', () => {
    expect(navTriggerLabel('ui.react_router.navigate')).toBe('navigate')
    expect(navTriggerLabel('Bấm nút Đặt tour')).toBe('Bấm nút Đặt tour')
    expect(navTriggerLabel(undefined)).toBe('điều hướng')
  })
})
