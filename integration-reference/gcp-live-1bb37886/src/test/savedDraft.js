// A saved fulfillment draft exactly as the release before these corrections wrote
// it (its own keys and value types), with every section filled in. Drafts like it
// are in production: they must load, edit, save and print. savedDraft.txt is that
// release's printed text for it.
export const SAVED_ORDER = {
  id: 'RTS-10049', client: 'Test Client', clientCode: 'CL01', state: 'SC', county: 'Greenville', type: 'Full Search',
  priority: 'normal', status: 'typing', assignedTo: 'user', assignedUserId: 'u1', progress: 75, eta: '2026-12-28', created: '2026-12-01',
  updatedAt: 'v1', completedDates: { screener: '2026-12-02', examiner: '2026-12-03' }, completedBy: {}, workflow: { singleSeating: true, invoiceAmount: 150 },
}
export const SAVED_DRAFT = {
  meta: { address: '12 Oak Street, Greenville, SC 29601', purpose: 'Purchase / New Loan', buyer: 'the Proposed Insured', seller: 'the Seller of record', parcelId: '',
    underwriter: 'Old Republic National Title', county: 'Greenville', state: 'SC', clientOrderNo: 'RTS-10049', productType: 'Full Search', recordOwner: 'Jane Roe', searchDate: '2026-12-02' },
  tax: { assessedLand: '40000', assessedBuilding: '160000', totalAssessed: '200000', parcelNo: '0123', taxYear: '2025', status: 'Paid',
    firstHalfAmount: '900', firstHalfPaidDate: '2025-07-01', secondHalfAmount: '900', secondHalfPaidDate: '2025-12-01', comments: 'none' },
  judgments: [{ id: 'j1', instrumentName: 'Judgment', caseNo: '24-CP-1', filedOn: '2024-02-03', recDate: '2024-02-05', book: '7', page: '70', amount: '1250.5', comments: '' }],
  namesSearched: [{ id: 'n1', value: 'Jane Roe' }, { id: 'n2', value: 'John Roe' }],
  additionalInfo: [{ id: 'a1', value: 'Corner lot' }],
  disclaimer: 'This Report is for information only.\nTaxes are provided as a courtesy only.',
  parcels: [{ id: 'p1', value: '0123-45-67' }],
  searchEffectiveAt: '2026-12-02T08:00',
  deeds: [
    { id: 'd1', deedType: 'Warranty Deed', consideration: '250000', grantor: 'John Doe', grantee: 'Jane Roe', dateOfDeed: '2020-05-06', recordedDate: '2020-05-08', book: '2590', page: '1234', instrument: '2020-0456', certOfTitle: '', documentNo: '', comments: '' },
    { id: 'd2', deedType: 'Deed of Distribution', consideration: '', grantor: 'Estate of Ann Doe', grantee: 'John Doe', dateOfDeed: '1999-01-02', recordedDate: '1999-01-04', book: '1800', page: '15', instrument: '', certOfTitle: '', documentNo: '', comments: '' },
  ],
  titleVesting: { text: '', isAuto: true, autoText: '' },
  legalDescription: 'All that lot of land\nknown as Lot 12.',
  estateType: 'Fee Simple',
  titleSearchDoc: { name: 'search.pdf', type: 'pdf', status: 'done', path: 'orders/x/doc.pdf', documentId: '11111111-1111-4111-8111-111111111111', size: 1200 },
  supplementaryDocs: [{ id: 's1', file: { name: 'plat.pdf', type: 'pdf', status: 'done', path: 'orders/x/plat.pdf', documentId: '22222222-2222-4222-8222-222222222222', size: 900 }, sendToCustomer: true }],
  requirements: [
    { id: 'r1', kind: 'text', text: 'Pay the agreed amount for the estate or interest to be insured.' },
    { id: 'r2', kind: 'text', text: 'Documents satisfactory to the Company that convey the Title or create the Mortgage to be insured must be properly authorized, executed, delivered, and recorded in the Public Records.\n    Duly authorized and executed Deed from the Seller of record to the Proposed Insured to be executed and recorded at closing.' },
    { id: 'r3', kind: 'mortgage', overridden: false, overrideText: '', lien: { borrower: 'Jane Roe', trustee: '', lender: 'First Bank', mortgagor: 'Jane Roe', instrumentName: 'Mortgage', dateOfMortgage: '2020-05-06', dateRecorded: '2020-05-08',
      amount: '200000', instrument: '', book: '5000', page: '100', certOfTitle: '', docNo: '', maturityDate: '2050-06-01', pudCondo: '', hyperlink: '', county: 'Greenville',
      assignments: [{ id: 'as1', assignor: 'First Bank', assignee: 'Second Bank', datedDate: '2021-01-02', recDate: '2021-01-05', book: '5100', page: '7' }], subordinations: [{ id: 'su1', text: 'Subordinated to Book 1, Page 2' }] } },
    { id: 'r4', kind: 'mortgage', overridden: true, overrideText: 'Satisfaction of the mortgage to Old Bank.', lien: { lender: 'Old Bank', county: 'Greenville', assignments: [], subordinations: [] } },
  ],
  requirementsNone: false,
  exceptions: [
    { id: 'e1', kind: 'text', text: 'Taxes for the current year.' },
    { id: 'e2', kind: 'platmaps', maps: [{ id: 'm1', date: '1998-03-04', book: '30', page: '9' }], overridden: false, overrideText: '' },
    { id: 'e3', kind: 'easement', recordedDate: '1999-02-03', book: '44', page: '55', overridden: false, overrideText: '' },
    { id: 'e4', kind: 'survey', surveyDate: '2019-04-05', surveyor: 'A. Surveyor', encroachmentDescription: 'fence over the line', overridden: false, overrideText: '' },
    { id: 'e5', kind: 'easement', recordedDate: '', book: '', page: '', overridden: true, overrideText: 'Typed easement.\nSecond line.' },
  ],
  exceptionsNone: false,
  invoice: {
    services: [{ id: 'i1', type: 'Full Search Plus Update', costPerUnit: 150, units: 1, locked: true }],
    additionalCosts: [{ id: 'c1', type: 'Copy Costs', costPerUnit: '2.50', units: '4' }, { id: 'c2', type: 'Discount', costPerUnit: '10', units: 1, discount: true }],
    chargeOnCancel: false,
  },
}

// The printed text of a commitment: what a reader sees, without the time it was made.
export const printedHtml = (html) => html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<title>[\s\S]*?<\/title>/, '').replace(/<br>|<\/(p|li|h1|h2|tr|div|ol|ul|table)>/g, '\n').replace(/<\/t[dh]>/g, ' | ').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .replace(/(Prepared|Generated) .*/g, '$1').split('\n').map(l => l.trim()).filter(Boolean).join('\n')
export const printedPdf = (def) => {
  const out = [], walk = (n) => {
    if (n == null) return
    if (typeof n === 'string' || typeof n === 'number') { out.push(String(n)); return }
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (Array.isArray(n.text)) out.push(n.text.map(t => (typeof t === 'string' ? t : t.text)).join(''))
    else for (const k of ['text', 'stack', 'columns', 'ol', 'ul']) walk(n[k])
    if (n.table) n.table.body.forEach(walk)
  }
  walk(def.content)
  return out.join('\n').replace(/Prepared .*/g, 'Prepared').split('\n').map(l => l.trim()).filter(Boolean).join('\n')
}
