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

describe.skipIf(!browserHere)('an amount', () => {
  it('shows thousands separators while it is typed, keeps the caret, and is stored plain', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    const judgment = () => page.evaluate(() => window.stored.judgments[0].amount)
    const amount = field(page.locator('div', { has: page.getByText('Case No.', { exact: true }) }).last().locator('xpath=ancestor::div[.//span[normalize-space(.)="Amount"]][1]'), 'Amount')
    const now = () => amount.evaluate((e) => `${e.value.slice(0, e.selectionStart)}|${e.value.slice(e.selectionStart)}`)
    expect(await amount.inputValue()).toBe('1,250.5')
    await amount.fill(''); await amount.focus()
    await page.keyboard.type('1250000.00'); expect(await now()).toBe('1,250,000.00|')
    for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('9'); expect(await now()).toBe('12,509|,000.00')
    await page.keyboard.press('Backspace'); expect(await now()).toBe('1,250|,000.00')
    await page.keyboard.press('Delete'); expect(await now()).toBe('125,0|00.00')
    await page.keyboard.press('ArrowRight'); await page.keyboard.press('Home'); for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Backspace'); expect(await now()).toBe('12|,000.00')
    await saved(page); expect(await judgment()).toBe('12000.00')
    expect(page.problems).toEqual([])
  }, 20000)

  it('in the charges is typed without losing the field after each key', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    await page.getByRole('button', { name: 'Add Cost' }).click()
    const row = page.locator('button[title="Remove"]').last().locator('xpath=..')
    await row.locator('select').selectOption('custom')
    const [type, cost, units] = [0, 1, 2].map((i) => row.locator('input').nth(i))
    await type.click({ clickCount: 3 }); await page.keyboard.type('Courier'); await page.keyboard.press('Tab')
    await page.keyboard.type('1234.5'); await page.keyboard.press('Tab'); await page.keyboard.press('End'); await page.keyboard.press('Backspace'); await page.keyboard.type('2')
    expect([await type.inputValue(), await cost.inputValue(), await units.inputValue()]).toEqual(['Courier', '1,234.5', '2'])
    expect((await saved(page)).invoice.additionalCosts.at(-1)).toMatchObject({ type: 'Courier', costPerUnit: '1234.5', units: '2' })
    expect(await page.getByText('$2,619.00').count()).toBeGreaterThan(0)      // 150 + 10 - 10 + 2,469
  }, 20000)
})

describe.skipIf(!browserHere)('unsaved changes in the mortgage drawer', () => {
  const drafts = (page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('lienDraft')).length)
  const editFirst = async (page) => { await page.getByText('Edit values').first().click(); const d = page.getByRole('dialog', { name: 'Mortgage Lien' }); await d.waitFor(); return d }
  const gone = (d) => d.waitFor({ state: 'detached' })
  const lien = async (page) => (await saved(page)).requirements[2].lien

  it('are asked about on closing, whichever way it is closed; untouched it just closes', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    let d = await editFirst(page)
    await page.keyboard.press('Escape'); await gone(d)
    d = await editFirst(page)
    const lender = field(d, 'Lender')
    await lender.fill('Third Bank')
    for (const close of [() => page.keyboard.press('Escape'), () => page.mouse.click(20, 400), () => d.getByLabel('Close drawer').click(), () => d.getByRole('button', { name: 'Cancel' }).click()]) {
      await close(); await page.getByRole('button', { name: 'Keep editing' }).click()
      expect(await lender.inputValue()).toBe('Third Bank')
    }
    expect(await drafts(page)).toBe(1)
    await page.keyboard.press('Escape'); await page.getByRole('button', { name: 'Discard changes' }).click(); await gone(d)
    expect([await drafts(page), (await lien(page))?.lender ?? 'First Bank']).toEqual([0, 'First Bank'])
    d = await editFirst(page); expect(await field(d, 'Lender').inputValue()).toBe('First Bank')
    await field(d, 'Lender').fill('Fourth Bank')
    await field(d, 'Date Recorded').fill('0230'); await d.getByRole('button', { name: 'Save to Requirement' }).click()
    expect(await focused(page)).toBe('Date Recorded')                          // an unfinished date is not dropped unseen
    await field(d, 'Date Recorded').fill('02/03/2020'); await d.getByRole('button', { name: 'Save to Requirement' }).click(); await gone(d)
    expect(await lien(page)).toMatchObject({ lender: 'Fourth Bank', dateRecorded: '2020-02-03' })
    expect([await drafts(page), page.problems]).toEqual([0, []])
  }, 30000)

  it('survive a closed page, also of a new mortgage, and are offered on reopening', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    let d = await newMortgage(page)
    await page.keyboard.type('New Bank'); await field(d, 'Amount').fill('5000')
    page.keep = await saved(page)
    expect(page.keep.requirements.at(-1).lien.lender).toBe('')
    await page.start()
    const last = () => page.getByText('Edit values').nth(1)
    await last().click(); d = page.getByRole('dialog', { name: 'Mortgage Lien' })
    await d.getByText(/Typed on this computer, last on \d\d\/\d\d\/\d{4} \d{1,2}:\d\d [AP]M/).waitFor()
    await d.getByLabel('Close drawer').click(); await gone(d); expect(await drafts(page)).toBe(1)      // no answer: still kept
    await last().click(); await d.getByRole('button', { name: 'Restore unsaved changes' }).click()
    expect([await field(d, 'Lender').inputValue(), await field(d, 'Amount').inputValue()]).toEqual(['New Bank', '5,000'])
    await d.getByRole('button', { name: 'Save to Requirement' }).click(); await gone(d)
    expect((await saved(page)).requirements.at(-1).lien).toMatchObject({ lender: 'New Bank', amount: '5000' })
    expect([await drafts(page), page.problems]).toEqual([0, []])
  }, 30000)
})

describe.skipIf(!browserHere)('a custom cost', () => {
  it('is named, priced and counted, and goes with the order on Submit', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    await page.getByRole('button', { name: 'Add Custom Cost' }).click()
    await page.getByPlaceholder('Name shown on the invoice').click()
    await page.keyboard.type('Courier to court'); await page.keyboard.press('Tab'); await page.keyboard.type('1025.50')
    const total = page.getByText('Final Billable Amount').locator('xpath=following-sibling::*')
    expect(await total.textContent()).toBe('$1,175.50')                     // 150 as saved, and 1,025.50
    expect((await saved(page)).invoice.additionalCosts.map((c) => [c.type, !!c.custom])).toEqual([['Copy Costs', false], ['Discount', false], ['Courier to court', true]])
    await page.getByRole('button', { name: /^Submit/ }).click()
    await page.waitForFunction(() => window.order.completedDates.typer)
    expect(await page.evaluate(() => [window.order.workflow.invoiceAmount, window.order.workflow.invoiceLines.at(-1)])).toEqual([1175.5, { kind: 'cost', label: 'Courier to court', units: 1, costPerUnit: 1025.5, amount: 1025.5 }])
    expect(page.problems).toEqual([])
  }, 20000)
})

describe.skipIf(!browserHere)('Submit', () => {
  const submit = (page) => page.getByRole('button', { name: 'Submit', exact: true }).click()
  const typed = (page) => page.evaluate(() => window.order.completedDates.typer || null)

  it('stops when the commitment PDF cannot be saved, keeps the typing, and can be tried again', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    await page.evaluate(() => { window.refuse = 'HTTP 503' })
    await page.getByPlaceholder('Current record owner').fill('Last Words')
    await submit(page)                                                          // before the typing pause that saves
    const alert = page.getByText(/^Not submitted: the commitment PDF could not be saved \(HTTP 503\)\. Your typing is saved\./)
    await alert.waitFor()
    expect([await typed(page), await page.evaluate(() => window.stored.meta.recordOwner)]).toEqual([null, 'Last Words'])
    await page.evaluate(() => { window.refuse = null }); await submit(page)
    await page.getByText('The desk').waitFor()
    expect(await page.evaluate(() => window.order.workflow.commitmentDoc)).toMatchObject({ name: 'Title Commitment - RTS-1.pdf', type: 'pdf' })
    expect([!!(await typed(page)), page.problems]).toEqual([true, []])
  }, 20000)

  it('stops when the typing cannot be saved, and at an unfinished date', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    await page.evaluate(() => { window.refuseSave = 'HTTP 500' }); await submit(page)
    await page.getByText(/^Not submitted: your typing could not be saved \(HTTP 500\)/).waitFor()
    await page.evaluate(() => { window.refuseSave = null })
    await field(page, 'Date of Deed').fill('01/02'); await submit(page)
    await page.getByText(/^A date or time is not complete/).waitFor()
    expect([await focused(page), await typed(page), page.problems]).toEqual(['Date of Deed', null, []])
  }, 20000)
})

describe.skipIf(!browserHere)('Shift+F3', () => {
  it('changes the case of the selection, or of the whole field, and Ctrl+Z takes it back', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    const owner = page.getByPlaceholder('Current record owner'), legal = page.getByPlaceholder(/^All that certain/)
    const now = (el) => el.evaluate((e) => [e.value, e.value.slice(e.selectionStart, e.selectionEnd)])
    await owner.fill('acme holdings, llc'); await owner.focus(); await page.keyboard.press('Home')
    const cycle = []
    for (let i = 0; i < 3; i++) { await page.keyboard.press('Shift+F3'); cycle.push(await now(owner)) }
    expect(cycle).toEqual([['Acme Holdings, LLC', ''], ['ACME HOLDINGS, LLC', ''], ['acme holdings, llc', '']])
    expect(await owner.evaluate((e) => e.selectionStart)).toBe(0)
    await legal.focus(); await page.keyboard.press('Control+Home'); for (let i = 0; i < 8; i++) await page.keyboard.press('Shift+ArrowRight')
    await page.keyboard.press('Shift+F3')
    expect(await now(legal)).toEqual(['ALL THAT lot of land\nknown as Lot 12.', 'ALL THAT'])
    expect((await saved(page)).legalDescription).toBe('ALL THAT lot of land\nknown as Lot 12.')
    await page.keyboard.press('Control+z')
    expect((await now(legal))[0]).toBe('All that lot of land\nknown as Lot 12.')
    const time = page.getByLabel('Search effective time')
    await time.focus(); await page.keyboard.press('Shift+F3'); expect(await time.inputValue()).toBe('8:00 AM')
    await page.getByText('Edit values').first().click(); const lender = field(page.getByRole('dialog', { name: 'Mortgage Lien' }), 'Lender')
    await lender.focus(); await page.keyboard.press('Shift+F3'); expect(await lender.inputValue()).toBe('FIRST BANK')
    expect(page.problems).toEqual([])
  }, 20000)
})

describe.skipIf(!browserHere)('names searched', () => {
  const names = (page) => page.getByPlaceholder('Name searched…').evaluateAll((all) => all.map((e) => e.value))
  const paste = (page, el, text) => page.evaluate((t) => navigator.clipboard.writeText(t), text).then(() => el.focus()).then(() => page.keyboard.press('Control+v'))

  it('a pasted list becomes one entry per name; a single name is pasted as usual', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    const entry = (i) => page.getByPlaceholder('Name searched…').nth(i)
    await page.getByRole('button', { name: 'Add multiple' }).click()
    await page.getByLabel('Names to add').fill('Ann Poe; JOHN ROE\n\n Acme, LLC ')
    await page.getByRole('button', { name: 'Add 2 names' }).click()
    expect(await names(page)).toEqual(['Jane Roe', 'John Roe', 'Ann Poe', 'Acme, LLC'])
    await entry(1).press('End'); await paste(page, entry(1), ' Jr\nPat Lee\r\nann poe\nKim Lee')
    expect(await names(page)).toEqual(['Jane Roe', 'John Roe Jr', 'Pat Lee', 'Kim Lee', 'Ann Poe', 'Acme, LLC'])
    await entry(0).press('End'); await paste(page, entry(0), ' Smith\n')
    expect((await saved(page)).namesSearched.map((n) => n.value)).toEqual(['Jane Roe Smith', 'John Roe Jr', 'Pat Lee', 'Kim Lee', 'Ann Poe', 'Acme, LLC'])
    expect((await page.evaluate(() => window.stored)).namesSearched[0].id).toBe('n1')
    expect(page.problems).toEqual([])
  }, 20000)

  it('fill the first, empty entry of a new order', async () => {
    const page = await openTypingScreen()
    await paste(page, page.getByPlaceholder('Name searched…'), 'A One\nB Two')
    expect(await names(page)).toEqual(['A One', 'B Two'])
  }, 20000)
})

describe.skipIf(!browserHere)('exceptions', () => {
  it('are added in one click, filled in, and moved up', async () => {
    const page = await openTypingScreen({ draft: SAVED_DRAFT })
    await page.getByRole('button', { name: 'Right of Way' }).click()
    const d = page.getByRole('dialog', { name: 'Exception' })
    await d.waitFor(); await page.waitForFunction(() => document.activeElement?.closest('[role=dialog]'))
    expect(await focused(page)).toBe('Heading')
    await page.keyboard.press('Tab'); await page.keyboard.type('01022020'); await page.keyboard.press('Tab'); await page.keyboard.type('X1')
    await field(d, 'Notes').click(); await page.keyboard.type('Line one'); await page.keyboard.press('Enter'); await page.waitForTimeout(900); await page.keyboard.type('Line two')
    await d.getByRole('button', { name: 'Save to Exception' }).click(); await d.waitFor({ state: 'detached' })
    const last = page.locator('#exceptions').getByTitle('Move up').last()
    await last.click()
    const stored = (await saved(page)).exceptions
    expect(stored.at(-2)).toMatchObject({ kind: 'entry', entryType: 'row', recordedDate: '2020-01-02', notes: 'Line one\nLine two', text: 'Right of Way\nRecorded 01/02/2020 as Instrument # X1.\nLine one\nLine two' })
    expect(stored.filter((e) => e.kind !== 'entry')).toEqual(SAVED_DRAFT.exceptions)
    expect(page.problems).toEqual([])
  }, 20000)
})
