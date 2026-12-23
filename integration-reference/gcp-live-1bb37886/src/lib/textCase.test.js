import { expect, it } from 'vitest'
import { nextCase, titleCase } from './textCase'

it('goes UPPER, lower, Title Case and round again; mixed text starts at UPPER', () => {
  const steps = (s, n = 4) => Array.from({ length: n }, () => (s = nextCase(s)))
  expect(steps('Jane roe')).toEqual(['JANE ROE', 'jane roe', 'Jane Roe', 'JANE ROE'])
  expect(steps('llc', 3)).toEqual(['LLC', 'llc', 'LLC'])
  expect(steps('123 -', 1)).toEqual(['123 -'])
})
it('title case keeps company and generation marks', () => {
  for (const [from, to] of [
    ['FIRST BANK OF THE USA, N.A.', 'First Bank Of The USA, N.A.'], ['acme holdings, llc and acme lp', 'Acme Holdings, LLC And Acme LP'], ['acme, inc.', 'Acme, INC.'],
    ['john doe ii, jim doe iii & al doe iv', 'John Doe II, Jim Doe III & Al Doe IV'], ["o'brien's smith-jones 1st", "O'Brien's Smith-Jones 1st"], ['lpa incline ivy', 'Lpa Incline Ivy'],
    ['lot 12\n“block b”', 'Lot 12\n“Block B”'], ['JOSÉ ÁLVAREZ', 'José Álvarez'], ['d’angelo v. acme l.l.c.', 'D’Angelo V. Acme L.L.C.'],
  ]) expect(titleCase(from)).toBe(to)
})
