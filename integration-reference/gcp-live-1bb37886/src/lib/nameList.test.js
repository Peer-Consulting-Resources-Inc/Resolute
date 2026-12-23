import { expect, it } from 'vitest'
import { splitNames } from './nameList'

it('one name per line or semicolon, tidied, each once', () => {
  expect(splitNames(' Jane Roe \r\n\r\nJohn Doe; ;JANE ROE\nAcme, LLC;\n')).toEqual(['Jane Roe', 'John Doe', 'Acme, LLC'])
  expect(splitNames('Roe\tJane\u0000\nDoe,\u00a0 John')).toEqual(['Roe Jane', 'Doe, John'])
  expect(splitNames('Jane Roe\nJohn Doe', ['jane  roe', null, undefined])).toEqual(['John Doe'])
  expect([splitNames(''), splitNames(null), splitNames(' ;\n')]).toEqual([[], [], []])
})
