// Several names pasted at once: one per line, or separated by semicolons.
const same = (name) => name.toLowerCase()

/** The names in a text, without blanks, repeats or any in `already`. */
export function splitNames(text, already = []) {
  const seen = new Set(already.map(n => same(tidy(n))))
  return String(text ?? '').split(/[\r\n;\v\f\u2028\u2029]+/).map(tidy).filter(n => n && !seen.has(same(n)) && seen.add(same(n)))
}
// Tabs (cells copied from a sheet) and stray control characters separate words, not names.
// eslint-disable-next-line no-control-regex
const tidy = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u00a0\u200b\ufeff\s]+/g, ' ').trim()
