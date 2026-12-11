// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { acknowledgeBanner, setOptIn } = vi.hoisted(() => ({
  acknowledgeBanner: vi.fn(async () => {}),
  setOptIn: vi.fn(async () => {})
}))

vi.mock('../../../diagnostics/telemetry/telemetry', () => ({
  PRIVACY_URL: 'https://orca.dev/docs/telemetry',
  acknowledgeBanner,
  setOptIn
}))

vi.mock('@/i18n/use-translate', () => ({
  useTranslate: () => (_key: string, fallback: string) => fallback
}))

vi.mock('@/lib/browser/navigation/app-http-link-open', () => ({
  openAppHttpLink: vi.fn()
}))

import { FirstLaunchBanner } from './FirstLaunchBanner'

describe('A-12 FirstLaunchBanner dismiss consent dark-pattern removal', () => {
  beforeEach(() => {
    acknowledgeBanner.mockClear()
    setOptIn.mockClear()
  })

  afterEach(() => {
    cleanup()
  })

  it('opts out (setOptIn(false)) instead of silently opting in when Dismiss notice (X) is clicked', async () => {
    const onResolve = vi.fn()
    const fetchSettings = vi.fn(async () => {})

    render(<FirstLaunchBanner onResolve={onResolve} fetchSettings={fetchSettings} />)

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))

    await waitFor(() => {
      expect(setOptIn).toHaveBeenCalledWith(false)
      expect(onResolve).toHaveBeenCalledTimes(1)
    })
    expect(acknowledgeBanner).not.toHaveBeenCalled()
  })
})
