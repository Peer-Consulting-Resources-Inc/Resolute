import { expect, it } from 'vitest'
import { showMoney, typeMoney } from './moneyInput'

it('stored amounts are shown with separators; anything else as it is', () => {
  expect([1250000, '1250000.00', '999', '1000', '12.', '.5', '', null, undefined, 0, '1.2.3', '-5'].map(showMoney))
    .toEqual(['1,250,000', '1,250,000.00', '999', '1,000', '12.', '.5', '', '', '', '0', '1.2.3', '-5'])
})
it('pasting and replacing keep only the amount', () => {
  expect(typeMoney('', '$1,250,000.00', 13)).toEqual({ stored: '1250000.00', shown: '1,250,000.00', caret: 12 })
  expect(typeMoney('1,234', '1,2x34', 4)).toEqual({ stored: '1234', shown: '1,234', caret: 3 })
  expect(typeMoney('1,234', '', 0)).toEqual({ stored: '', shown: '', caret: 0 })
})
