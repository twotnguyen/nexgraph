import { test, expect } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { launchApp, openAndIndexProject } from './helpers'

const NESTED_FIXTURE: Record<string, string> = {
  '.github/workflows/ci.yml': [
    'name: CI Pipeline',
    'on: [push]',
    'jobs:',
    '  build-and-test:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: Checkout',
    '        uses: actions/checkout@v4',
    '      - name: Run tests',
    '        run: npm test',
    ''
  ].join('\n'),
  'src/domain/order.port.ts': [
    'export interface OrderPort {',
    '  save(id: string): Promise<void>',
    '}',
    ''
  ].join('\n'),
  'src/domain/order.entity.ts': [
    'import { PgAdapter } from "../infrastructure/pg.adapter"',
    'export class OrderEntity {',
    '  persist() {',
    '    return new PgAdapter().save("1")',
    '  }',
    '}',
    ''
  ].join('\n'),
  'src/application/create_order.usecase.ts': [
    'import { OrderEntity } from "../domain/order.entity"',
    'import { OrderPort } from "../domain/order.port"',
    'export class CreateOrderUseCase {',
    '  constructor(private readonly port: OrderPort) {}',
    '  execute() {',
    '    const entity = new OrderEntity()',
    '    return this.port.save(String(entity))',
    '  }',
    '}',
    ''
  ].join('\n'),
  'src/infrastructure/pg.adapter.ts': [
    'import { Pool } from "pg"',
    'import Redis from "ioredis"',
    'import { OrderPort } from "../domain/order.port"',
    'export class PgAdapter implements OrderPort {',
    '  private dbUrl = process.env.DATABASE_URL',
    '  private missingKey = process.env.MISSING_EXAMPLE_KEY',
    '  async save(id: string) {',
    '    void Pool; void Redis; void this.dbUrl; void this.missingKey; void id',
    '  }',
    '}',
    ''
  ].join('\n'),
  'src/presentation/order.controller.ts': [
    'import { CreateOrderUseCase } from "../application/create_order.usecase"',
    'export class OrderController {',
    '  constructor(private readonly uc: CreateOrderUseCase) {}',
    '  post() {',
    '    return this.uc.execute()',
    '  }',
    '}',
    ''
  ].join('\n')
}

test('[E2E-M2-C4-STACK-INFRA] Kiến trúc C4, Tech stack, Hạ tầng & Cấu hình và So sánh mô hình hoạt động end-to-end', { tag: '@observation' }, async () => {
  const session = await launchApp({
    projectName: 'm2-c4-stack-infra-demo',
    fixture: {
      'package.json': JSON.stringify({
        name: 'm2-platform',
        version: '1.0.0',
        dependencies: {
          '@nestjs/common': '^10.0.0',
          pg: '^8.11.0',
          ioredis: '^5.4.0',
          'unused-pkg': '^1.0.0'
        },
        devDependencies: {
          vitest: '^1.0.0'
        }
      }, null, 2),
      'package-lock.json': JSON.stringify({
        name: 'm2-platform',
        lockfileVersion: 3,
        packages: {
          'node_modules/pg': { version: '8.11.5', license: 'MIT' },
          'node_modules/ioredis': { version: '5.4.1', license: 'MIT' },
          'node_modules/unused-pkg': { version: '1.0.0', license: 'Apache-2.0' }
        }
      }, null, 2),
      Dockerfile: 'FROM node:20-alpine\nEXPOSE 3000\nENV NODE_ENV=production\n',
      'docker-compose.yml': [
        'services:',
        '  api:',
        '    build: .',
        '    ports:',
        '      - "3000:3000"',
        '    environment:',
        '      COMPOSE_API_KEY: SUPER_SECRET_COMPOSE_VALUE',
        '      REDIS_HOST: redis',
        '  postgres:',
        '    image: postgres:16',
        '  redis:',
        '    image: redis:7',
        ''
      ].join('\n'),
      '.env.example': 'DATABASE_URL=postgres://localhost:5432/app\nPORT=3000\n',
      '.env': 'DATABASE_URL=postgres://prod:REAL_DOTENV_SECRET_NEVER_SHOWN@db/prod\nJWT_SECRET=REAL_JWT_SECRET_NEVER_SHOWN\n'
    }
  })

  try {
    for (const [rel, text] of Object.entries(NESTED_FIXTURE)) {
      const target = join(session.projectDir, rel)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, text, 'utf8')
    }

    await openAndIndexProject(session)
    const { page } = session

    const workspaceTabs = page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })
    await expect(workspaceTabs).toBeVisible({ timeout: 30_000 })

    // 1. Thẻ Kiến trúc C4: Context -> Container -> Component + Export
    await workspaceTabs.getByRole('tab', { name: 'Kiến trúc C4', exact: true }).click()
    await expect(workspaceTabs.getByRole('tab', { name: 'Kiến trúc C4', exact: true })).toHaveAttribute('aria-selected', 'true')

    const c4Panel = page.getByRole('tabpanel', { name: 'Kiến trúc C4' })
    await expect(c4Panel.locator('.c4-flow .react-flow__node').first()).toBeVisible({ timeout: 30_000 })
    await expect(c4Panel).toContainText('PostgreSQL')

    await c4Panel.getByRole('tab', { name: 'Container', exact: true }).click()
    await expect(c4Panel.locator('.c4-flow .react-flow__node').first()).toBeVisible({ timeout: 15_000 })

    await c4Panel.getByRole('tab', { name: 'Component', exact: true }).click()
    await expect(c4Panel.locator('.c4-flow .react-flow__node').first()).toBeVisible({ timeout: 15_000 })

    await c4Panel.getByRole('button', { name: /Xuất/ }).first().click()
    const c4ExportItem = page.getByRole('menuitem', { name: /Mermaid|Markdown|SVG/i }).first()
    await expect(c4ExportItem).toBeVisible({ timeout: 5_000 })
    await c4ExportItem.click()
    await expect(c4Panel.locator('.c4-notice')).toBeVisible({ timeout: 5_000 })

    // 2. Thẻ Tech stack: bảng phụ thuộc + Tech Radar + Export
    await workspaceTabs.getByRole('tab', { name: 'Tech stack', exact: true }).click()
    await expect(workspaceTabs.getByRole('tab', { name: 'Tech stack', exact: true })).toHaveAttribute('aria-selected', 'true')

    const stackPanel = page.getByRole('tabpanel', { name: 'Tech stack' })
    await expect(stackPanel.locator('.stack-table')).toBeVisible({ timeout: 30_000 })
    await expect(stackPanel.locator('.stack-table')).toContainText('pg')
    await expect(stackPanel.locator('.stack-table')).toContainText('unused-pkg')
    await expect(stackPanel.getByRole('region', { name: 'Tech Radar' })).toBeVisible()

    await stackPanel.getByRole('button', { name: /Xuất/ }).first().click()
    const stackExportItem = page.getByRole('menuitem', { name: /Markdown|CSV|SVG/i }).first()
    await expect(stackExportItem).toBeVisible({ timeout: 5_000 })
    await stackExportItem.click()
    await expect(stackPanel.locator('.stack-notice')).toBeVisible({ timeout: 5_000 })

    // 3. Thẻ Hạ tầng & Cấu hình: Container/K8s + CI/CD Pipeline + Biến môi trường (0 lộ giá trị .env) + Export
    await workspaceTabs.getByRole('tab', { name: 'Hạ tầng & Cấu hình', exact: true }).click()
    await expect(workspaceTabs.getByRole('tab', { name: 'Hạ tầng & Cấu hình', exact: true })).toHaveAttribute('aria-selected', 'true')

    const infraPanel = page.getByRole('tabpanel', { name: 'Hạ tầng & Cấu hình' })
    await expect(infraPanel.getByRole('region', { name: 'CI/CD Pipelines' })).toBeVisible({ timeout: 30_000 })
    await expect(infraPanel).toContainText('CI Pipeline')
    await expect(infraPanel).toContainText('DATABASE_URL')
    await expect(infraPanel).toContainText('MISSING_EXAMPLE_KEY')

    const infraText = await infraPanel.innerText()
    expect(infraText).not.toContain('REAL_DOTENV_SECRET_NEVER_SHOWN')
    expect(infraText).not.toContain('REAL_JWT_SECRET_NEVER_SHOWN')
    expect(infraText).not.toContain('SUPER_SECRET_COMPOSE_VALUE')

    await infraPanel.getByRole('button', { name: /Xuất/ }).first().click()
    const infraExportItem = page.getByRole('menuitem', { name: /Markdown|CSV|Mermaid/i }).first()
    await expect(infraExportItem).toBeVisible({ timeout: 5_000 })
    await infraExportItem.click()
    await expect(infraPanel.locator('.infra-notice')).toBeVisible({ timeout: 5_000 })

    // 4. Thẻ Kiến trúc -> chế độ So sánh mô hình
    await workspaceTabs.getByRole('tab', { name: 'Kiến trúc', exact: true }).click()
    await expect(workspaceTabs.getByRole('tab', { name: 'Kiến trúc', exact: true })).toHaveAttribute('aria-selected', 'true')

    const archPanel = page.getByRole('tabpanel', { name: 'Kiến trúc' })
    const compareBtn = archPanel.getByRole('button', { name: 'So sánh mô hình' })
    await expect(compareBtn).toBeVisible({ timeout: 15_000 })
    await compareBtn.click()

    await expect(archPanel.getByRole('region', { name: 'Mô hình chuẩn' })).toBeVisible({ timeout: 30_000 })
    await expect(archPanel.getByRole('region', { name: 'Thực tế dự án' })).toBeVisible()
    await expect(archPanel).toContainText('order.entity.ts')
  } finally {
    await session.close()
  }
})
