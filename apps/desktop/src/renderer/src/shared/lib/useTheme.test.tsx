// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { WorkbenchBar } from '../../app/layout/WorkbenchBar'
import { currentTheme, initializeTheme } from './useTheme'
import { installKeymap } from './commands'

beforeAll(() => installKeymap())

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('data-appearance')
  localStorage.removeItem('nexgraph.theme')
})

it('applies the saved theme at startup and stores the theme picked in the workbench', async () => {
  localStorage.setItem('nexgraph.theme', 'dark')
  initializeTheme()
  render(<WorkbenchBar />)
  expect(currentTheme()).toBe('dark')
  await userEvent.click(screen.getByRole('button', { name: 'Giao diện: NexGraph Tối' }))
  await userEvent.click(screen.getByRole('option', { name: /Catppuccin Latte/ }))
  expect(screen.queryByRole('dialog', { name: 'Chọn chủ đề màu' })).not.toBeInTheDocument()
  expect(localStorage.getItem('nexgraph.theme')).toBe('catppuccin-latte')
  expect(document.documentElement.dataset.theme).toBe('catppuccin-latte')
  expect(currentTheme()).toBe('light')
  localStorage.setItem('nexgraph.theme', 'removed-theme')
  initializeTheme()
  expect(document.documentElement.dataset.theme).toBe('light')
})

it('previews while moving through the list and Escape restores the saved theme', async () => {
  localStorage.setItem('nexgraph.theme', 'wu-dark')
  initializeTheme()
  render(<WorkbenchBar />)
  await userEvent.click(screen.getByRole('button', { name: 'Giao diện: Studio Dark' }))
  const search = screen.getByRole('combobox', { name: 'Chọn chủ đề màu' })
  await userEvent.type(search, 'one')
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['One DarkTối', 'One LightSáng'])
  expect(document.documentElement.dataset.theme).toBe('one-dark')
  await userEvent.keyboard('{ArrowDown}')
  expect(document.documentElement.dataset.theme).toBe('one-light')
  await userEvent.keyboard('{Escape}')
  expect(document.documentElement.dataset.theme).toBe('wu-dark')
  expect(localStorage.getItem('nexgraph.theme')).toBe('wu-dark')
})

it('GUI-08: không lặp nhãn NexGraph Tối Tối / NexGraph Sáng Sáng trong bộ chọn chủ đề', async () => {
  localStorage.setItem('nexgraph.theme', 'dark')
  initializeTheme()
  render(<WorkbenchBar />)
  await userEvent.click(screen.getByRole('button', { name: 'Giao diện: NexGraph Tối' }))
  const search = screen.getByRole('combobox', { name: 'Chọn chủ đề màu' })
  await userEvent.type(search, 'NexGraph')
  const texts = screen.getAllByRole('option').map((o) => o.textContent)
  expect(texts).toEqual(['NexGraph Tối', 'NexGraph Sáng'])
})

it('flushes Blink style sync sheet and colorScheme when switching dark -> light -> catppuccin-mocha', async () => {
  localStorage.setItem('nexgraph.theme', 'dark')
  initializeTheme()
  expect(document.documentElement.style.colorScheme).toBe('dark')
  const firstSync = document.getElementById('nx-theme-sync')?.textContent ?? ''
  expect(firstSync).toContain("data-theme='dark'")

  render(<WorkbenchBar />)
  await userEvent.click(screen.getByRole('button', { name: 'Giao diện: NexGraph Tối' }))
  await userEvent.click(screen.getByRole('option', { name: /NexGraph Sáng/ }))
  expect(document.documentElement.dataset.theme).toBe('light')
  expect(document.documentElement.style.colorScheme).toBe('light')
  const lightSync = document.getElementById('nx-theme-sync')?.textContent ?? ''
  expect(lightSync).toContain("data-theme='light'")
  expect(lightSync).not.toBe(firstSync)

  await userEvent.click(screen.getByRole('button', { name: 'Giao diện: NexGraph Sáng' }))
  await userEvent.click(screen.getByRole('option', { name: /Catppuccin Mocha/ }))
  expect(document.documentElement.dataset.theme).toBe('catppuccin-mocha')
  expect(document.documentElement.style.colorScheme).toBe('dark')
  expect(document.getElementById('nx-theme-sync')?.textContent).toContain("data-theme='catppuccin-mocha'")
})
