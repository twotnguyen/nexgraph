import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { launchApp, openAndIndexProject } from './helpers'

const M3_NESTED_FIXTURE: Record<string, string> = {
  'db/schema.sql': [
    'CREATE TABLE public.orders (',
    '  id uuid PRIMARY KEY,',
    '  title text NOT NULL',
    ');',
    ''
  ].join('\n'),
  'server/orders.repo.ts': [
    'export class OrdersRepo {',
    '  list() {',
    '    return prisma.orders.findMany()',
    '  }',
    '}',
    ''
  ].join('\n'),
  'server/orders.controller.ts': [
    'import { OrdersRepo } from "./orders.repo"',
    '@Controller("api/orders")',
    'export class OrdersController {',
    '  constructor(private readonly repo: OrdersRepo) {}',
    '  @Get()',
    '  listOrders() {',
    '    return this.repo.list()',
    '  }',
    '}',
    ''
  ].join('\n'),
  'src/store/ordersSlice.ts': [
    'import { createSlice } from "@reduxjs/toolkit"',
    'export const ordersSlice = createSlice({',
    '  name: "orders",',
    '  initialState: { items: [] },',
    '  reducers: {',
    '    setOrders: (state, action) => {',
    '      state.items = action.payload',
    '    }',
    '  }',
    '})',
    ''
  ].join('\n'),
  'src/components/OrderCard.tsx': [
    'export function OrderCard({ title, total }: { title: string; total: number }) {',
    '  return <article>{title}: {total}</article>',
    '}',
    ''
  ].join('\n'),
  'src/screens/OrdersScreen.tsx': [
    'import React from "react"',
    'import { useNavigate } from "react-router-dom"',
    'import { useSelector, useDispatch } from "react-redux"',
    'import { OrderCard } from "../components/OrderCard"',
    'export function OrdersScreen() {',
    '  const navigate = useNavigate()',
    '  const dispatch = useDispatch()',
    '  const items = useSelector((s: any) => s.orders.items)',
    '  function loadOrders() {',
    '    fetch("/api/orders")',
    '    dispatch(setOrders([]))',
    '  }',
    '  function openDetail() {',
    '    navigate("/orders/42")',
    '  }',
    '  return (',
    '    <main onClick={loadOrders}>',
    '      <OrderCard title="Sample" total={1} />',
    '      <button onClick={openDetail}>Detail</button>',
    '    </main>',
    '  )',
    '}',
    ''
  ].join('\n'),
  'src/screens/OrderDetailScreen.tsx': [
    'import React from "react"',
    'export function OrderDetailScreen() {',
    '  return <section>Order Detail</section>',
    '}',
    ''
  ].join('\n'),
  'src/App.tsx': [
    'import { Routes, Route } from "react-router-dom"',
    'import { OrdersScreen } from "./screens/OrdersScreen"',
    'import { OrderDetailScreen } from "./screens/OrderDetailScreen"',
    'export function App() {',
    '  return (',
    '    <Routes>',
    '      <Route path="/orders" element={<OrdersScreen />} />',
    '      <Route path="/orders/:id" element={<OrderDetailScreen />} />',
    '    </Routes>',
    '  )',
    '}',
    ''
  ].join('\n')
}

// biome-ignore lint/correctness/noEmptyPattern: Playwright yêu cầu destructuring ở tham số đầu.
test('[E2E-M3-SCREENS] Màn hình & Giao diện: Storyboard, Component Treemap, State Management, User Journeys và Export hoạt động end-to-end', { tag: '@observation' }, async ({}) => {
  const session = await launchApp({
    projectName: 'm3-screens-demo',
    fixture: {
      'package.json': JSON.stringify(
        {
          name: 'm3-screens-app',
          version: '1.0.0',
          dependencies: {
            react: '^18.2.0',
            'react-router-dom': '^6.22.0',
            '@reduxjs/toolkit': '^2.2.0',
            'react-redux': '^9.1.0'
          }
        },
        null,
        2
      )
    }
  })

  try {
    for (const [rel, text] of Object.entries(M3_NESTED_FIXTURE)) {
      const target = join(session.projectDir, rel)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, text, 'utf8')
    }

    await openAndIndexProject(session)
    const { page } = session

    const workspaceTabs = page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })
    await expect(workspaceTabs).toBeVisible({ timeout: 30_000 })

    // 1. Chuyển sang thẻ Màn hình -> Storyboard (NAVIGATES_TO + React Router + API + Redux state)
    await workspaceTabs.getByRole('tab', { name: 'Màn hình', exact: true }).click()
    await expect(workspaceTabs.getByRole('tab', { name: 'Màn hình', exact: true })).toHaveAttribute('aria-selected', 'true')

    const screensPanel = page.getByRole('tabpanel', { name: 'Màn hình' })
    await expect(screensPanel.locator('.screens-flow-canvas .react-flow__node').first()).toBeVisible({ timeout: 30_000 })
    const ordersCard = screensPanel.getByRole('article', { name: 'OrdersScreen' })
    await expect(ordersCard).toBeVisible()
    await expect(ordersCard).toContainText('/orders')
    await expect(ordersCard).toContainText('GET /api/orders')
    await expect(ordersCard).toContainText('ordersSlice')
    await expect(screensPanel.getByRole('article', { name: 'OrderDetailScreen' })).toBeVisible()

    // 2. Cây Component & Treemap
    await screensPanel.getByRole('tab', { name: /Cây Component & Treemap/ }).click()
    const compTree = screensPanel.getByRole('region', { name: 'Cây Component & Widget' })
    await expect(compTree).toBeVisible({ timeout: 15_000 })
    await expect(compTree).toContainText('OrderCard')
    const treemap = screensPanel.getByRole('region', { name: 'Treemap theo số dòng mã (LOC)' })
    await expect(treemap.locator('svg.screens-treemap-svg')).toBeVisible()

    // 3. State Management (Redux Slice + readers/writers + event flow)
    await screensPanel.getByRole('tab', { name: /State Management/ }).click()
    const storeCard = screensPanel.getByRole('article', { name: 'ordersSlice' })
    await expect(storeCard).toBeVisible({ timeout: 15_000 })
    await expect(storeCard).toContainText('OrdersScreen')
    await expect(screensPanel.getByRole('region', { name: 'Luồng sự kiện UI' })).toBeVisible()

    // 4. Luồng người dùng (Screen -> API -> Handler -> DB Table)
    await screensPanel.getByRole('tab', { name: /Luồng người dùng/ }).click()
    await expect(screensPanel.locator('.screens-journey-card').first()).toBeVisible({ timeout: 15_000 })
    await expect(screensPanel).toContainText('GET /api/orders')
    await expect(screensPanel).toContainText('orders')

    // 5. Xuất (Mermaid / Markdown / CSV / SVG)
    await screensPanel.getByRole('button', { name: /Xuất/ }).first().click()
    const exportItem = page.getByRole('menuitem', { name: /Mermaid|Markdown|CSV|SVG/i }).first()
    await expect(exportItem).toBeVisible({ timeout: 5_000 })
    await exportItem.click()
    await expect(screensPanel.locator('.screens-notice')).toBeVisible({ timeout: 5_000 })
  } finally {
    await session.close()
  }
})
