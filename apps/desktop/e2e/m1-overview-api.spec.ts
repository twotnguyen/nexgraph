import { test, expect } from '@playwright/test'
import { launchApp, openAndIndexProject } from './helpers'

test('[E2E-M1-OVERVIEW-API] Tổng quan dự án và danh mục API hoạt động trên dự án có HTTP routes', { tag: '@observation' }, async () => {
  const session = await launchApp({
    projectName: 'm1-overview-api-demo',
    initGit: true,
    fixture: {
      'package.json': JSON.stringify({
        name: 'orders-service',
        version: '1.0.0',
        dependencies: { '@nestjs/common': '^10.0.0', pg: '^8.11.0' }
      }, null, 2),
      'schema.sql': [
        'CREATE TABLE orders (',
        '  id INTEGER PRIMARY KEY,',
        '  customer_id INTEGER NOT NULL,',
        '  total INTEGER NOT NULL',
        ');',
        ''
      ].join('\n'),
      'orders.service.ts': [
        'export class OrdersService {',
        '  async listOrders() {',
        '    return "SELECT id, total FROM orders"',
        '  }',
        '  async createOrder(_id: number) {',
        '    return "INSERT INTO orders (id, customer_id, total) VALUES (1, 1, 100)"',
        '  }',
        '}',
        ''
      ].join('\n'),
      'orders.controller.ts': [
        'import { Controller, Get, Post } from "@nestjs/common"',
        'import { OrdersService } from "./orders.service"',
        '',
        '@Controller("orders")',
        'export class OrdersController {',
        '  constructor(private readonly service: OrdersService) {}',
        '',
        '  @Get()',
        '  findAll() {',
        '    return this.service.listOrders()',
        '  }',
        '',
        '  @Post()',
        '  create() {',
        '    return this.service.createOrder(1)',
        '  }',
        '}',
        ''
      ].join('\n'),
      'health.controller.ts': [
        'import { Controller, Get } from "@nestjs/common"',
        '',
        '@Controller("health")',
        'export class HealthController {',
        '  @Get()',
        '  check() {',
        '    return { ok: true }',
        '  }',
        '}',
        ''
      ].join('\n'),
      'client.ts': [
        'export async function fetchOrders() {',
        '  return fetch("/orders")',
        '}',
        ''
      ].join('\n')
    }
  })

  try {
    await openAndIndexProject(session)
    const { page } = session

    const workspaceTabs = page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })
    await expect(workspaceTabs).toBeVisible({ timeout: 30_000 })
    await expect(workspaceTabs.getByRole('tab', { name: 'Tổng quan', exact: true })).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 })

    // 1. Tab Tổng quan dự án: hiển thị heading, identity, metrics và preview cards
    const overviewPanel = page.getByRole('tabpanel', { name: 'Tổng quan' })
    await expect(overviewPanel).toBeVisible()
    await expect(overviewPanel.getByRole('heading', { name: 'm1-overview-api-demo' })).toBeVisible({ timeout: 30_000 })
    await expect(overviewPanel.getByRole('list', { name: 'Chỉ số tóm tắt' })).toBeVisible({ timeout: 15_000 })
    await expect(overviewPanel.getByRole('region', { name: 'Danh tính và kiến trúc dự án' })).toBeVisible({ timeout: 15_000 })
    await expect(overviewPanel.getByRole('region', { name: 'Các góc nhìn phân tích' })).toBeVisible({ timeout: 15_000 })
    await expect(overviewPanel.getByRole('button', { name: /API & Routes/ })).toBeVisible({ timeout: 15_000 })

    // 2. Chuyển sang tab API: kiểm tra danh sách route, lọc endpoint, sequence diagram và xuất
    await workspaceTabs.getByRole('tab', { name: 'API', exact: true }).click()
    await expect(workspaceTabs.getByRole('tab', { name: 'API', exact: true })).toHaveAttribute('aria-selected', 'true')

    const apiPanel = page.getByRole('tabpanel', { name: 'API' })
    await expect(apiPanel).toBeVisible()
    await expect(apiPanel.getByText('/orders').first()).toBeVisible({ timeout: 30_000 })
    await expect(apiPanel.getByText('/health').first()).toBeVisible({ timeout: 15_000 })

    // Lọc endpoint theo từ khóa "health"
    const searchInput = apiPanel.locator('input[type="search"], input[placeholder*="Lọc"], input[placeholder*="Tìm"]').first()
    await expect(searchInput).toBeVisible()
    await searchInput.fill('health')
    await expect(apiPanel.getByText('/health').first()).toBeVisible()
    await expect(apiPanel.getByText('/orders')).toHaveCount(0)

    // Mở route /health (0 bảng) -> xem Sequence Diagram
    await apiPanel.getByText('/health').first().click()
    const seqTab = apiPanel.getByRole('tab', { name: /Sequence|Tuần tự|Luồng/i }).first()
    if (await seqTab.count()) await seqTab.click()
    await expect(apiPanel.locator('.db-seq-svg, .db-seq-wrap, .api-seq-wrap, [aria-label*="Sequence" i], [aria-label*="Tuần tự" i]').first()).toBeVisible({ timeout: 15_000 })

    // Kích hoạt xuất (OpenAPI / Markdown / SVG)
    const exportBtn = apiPanel.getByRole('button', { name: /Xuất/ }).first()
    await expect(exportBtn).toBeVisible()
    await exportBtn.click()
    const exportMenuItem = page.getByRole('menuitem', { name: /OpenAPI|Markdown|SVG/i }).first()
    await expect(exportMenuItem).toBeVisible({ timeout: 5_000 })
    await exportMenuItem.click()
  } finally {
    await session.close()
  }
})
