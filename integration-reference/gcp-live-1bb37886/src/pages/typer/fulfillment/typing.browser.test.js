// Typing on the real screen, key by key. Skipped where no Chromium is installed
// (npx playwright install chromium).
import { afterAll, describe, expect, it } from 'vitest'
import { browserHere, closeBrowser, field, focused, openTypingScreen } from '../../../test/typingScreen'
import { SAVED_DRAFT } from '../../../test/savedDraft'

afterAll(closeBrowser)
const saved = async (page) => { await page.waitForTimeout(800); return page.evaluate(() => window.stored) }

describe.skipIf(!browserHere)('dates on the typing screen', () => {
  it('are typed as mm/dd/yyyy whatever the browser language, and stored as before', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    const date = field(page, 'Date of Deed')
    expect(await date.inputValue()).toBe('05/06/2020')
    await date.click({ clickCount: 3 }); await page.keyboard.type('01152026'); await page.keyboard.press('Tab')
    expect(await date.inputValue()).toBe('01/15/2026')
    // corrected in the middle: the caret stays where it is
    await date.focus(); await page.keyboard.press('Home'); await page.keyboard.press('Delete'); await page.keyboard.press('Delete'); await page.keyboard.type('03')
    expect([await date.inputValue(), await date.evaluate((e) => e.selectionStart)]).toEqual(['03/15/2026', 2])
    expect((await saved(page)).deeds[0].dateOfDeed).toBe('2026-03-15')
    // a day that does not exist is said, and not stored
    await date.click({ clickCount: 3 }); await page.keyboard.type('02302026')
    await page.getByText('This date does not exist').waitFor()
    expect((await saved(page)).deeds[0].dateOfDeed).toBe('')
    // the next record shows its own dates
    await page.getByRole('button', { name: '#2' }).click({ position: { x: 4, y: 4 } })
    expect(await field(page, 'Date of Deed').inputValue()).toBe('01/02/1999')
    expect(page.problems).toEqual([])
  }, 20000)

  it('the effective date and time are always there, empty, and stay as entered', async () => {
    const page = await openTypingScreen()
    const date = page.getByLabel('Search effective date'), time = page.getByLabel('Search effective time')
    expect([await date.inputValue(), await time.inputValue()]).toEqual(['', ''])
    await date.click(); await page.keyboard.type('12/2/2026'); await page.keyboard.press('Tab'); await page.keyboard.type('8:30'); await page.keyboard.press('Tab')
    await page.getByText('Add AM or PM.').waitFor()
    expect((await saved(page)).searchEffectiveAt).toBe('2026-12-02T')
    await time.click(); await page.keyboard.press('End'); await page.keyboard.type('p'); await page.keyboard.press('Tab')
    expect([await date.inputValue(), await time.inputValue()]).toEqual(['12/02/2026', '8:30 PM'])
    expect((await saved(page)).searchEffectiveAt).toBe('2026-12-02T20:30')
    await page.getByRole('button', { name: 'Clear' }).click()
    expect([await date.inputValue(), await time.inputValue(), (await saved(page)).searchEffectiveAt]).toEqual(['', '', ''])
    expect(page.problems).toEqual([])
  }, 20000)
})

const newMortgage = async (page) => {
  await page.getByRole('button', { name: 'Add Requirement' }).click()
  await page.getByText('Mortgage payoff', { exact: true }).click()
  const drawer = page.getByRole('dialog', { name: 'Mortgage Lien' })
  await drawer.waitFor()
  await page.waitForFunction(() => document.activeElement?.closest('[role=dialog]'))
  return drawer
}

describe.skipIf(!browserHere)('the mortgage drawer from the keyboard', () => {
  it('Tab goes field by field, and typing stays in its field while the screen saves and refreshes behind it', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    const drawer = await newMortgage(page)
    const LABELS = ['Lender', 'Mortgagor / Borrower', 'Trustee', 'Instrument Name', 'Date of Mortgage', 'Date Recorded', 'Amount', 'Instrument #', 'Book', 'Page', 'Maturity Date']
    const went = []
    for (const [i, label] of LABELS.entries()) {
      went.push(await focused(page))
      await page.keyboard.type(/Date/.test(label) ? '0102' : '12')
      if (i === 1) { await page.evaluate(() => window.orderChanged()); await page.waitForTimeout(900) }       // the draft is saved, the order read again
      await page.keyboard.type(/Date/.test(label) ? '2026' : '34')
      await page.keyboard.press('Tab')
    }
    expect(went).toEqual(LABELS)
    const values = []
    for (const label of LABELS) values.push((await field(drawer, label).inputValue()).replace(',', ''))
    expect(values).toEqual(LABELS.map((l) => (/Date/.test(l) ? '01/02/2026' : '1234')))
    await field(drawer, 'Page').focus(); await page.keyboard.press('Shift+Tab')
    expect(await focused(page)).toBe('Book')
    expect(page.problems).toEqual([])
  }, 20000)
})
