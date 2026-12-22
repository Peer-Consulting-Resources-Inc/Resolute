import { describe, it, expect } from 'vitest'
import { acceptsFor, describeRules, fileRefusal, fmtSize, maxBytesFor, sortFiles, typeLabel } from './fileRules'
import { expectedType, maxBytesFor as serverMaxBytes, KINDS } from '../../services/api/src/fileCheck.js'

const MB = 1024 * 1024
const f = (name, size = 10) => ({ name, size })

describe('which files may be added to an order', () => {
  it('says the same as the server for every kind and extension', () => {
    const allowed = (kind, ext) => { try { return !!expectedType(kind, `a.${ext}`) } catch { return false } }
    for (const kind of KINDS) {
      expect([kind, maxBytesFor(kind)]).toEqual([kind, serverMaxBytes(kind)])
      for (const ext of ['pdf', 'doc', 'docx', 'txt', 'jpg', 'jpeg', 'png', 'tif', 'tiff', 'exe', 'zip', 'html', 'csv']) {
        expect([kind, ext, !fileRefusal(f(`a.${ext}`), kind)]).toEqual([kind, ext, allowed(kind, ext)])
      }
    }
  })

  it('order documents take .txt and 100 MB; messages and check scans stay as they were', () => {
    expect(acceptsFor('client')).toContain('.txt'); expect(acceptsFor('client')).toContain('text/plain')
    expect(acceptsFor('message')).not.toContain('txt')
    expect(describeRules('examiner')).toBe('PDF, Word or text (.txt) · up to 100 MB each')
    expect(fileRefusal(f('NOTES.TXT', 100 * MB), 'supplementary')).toBeNull()
    expect(fileRefusal(f('a.pdf', 100 * MB + 1), 'supplementary')).toBe('the file is larger than 100 MB')
    expect(fileRefusal(f('a.pdf', 25 * MB + 1), 'message')).toBe('the file is larger than 25 MB')
    expect(fileRefusal(f('a.pdf', 0), 'client')).toBe('the file is empty')
    expect(fileRefusal(f('folder'), 'client')).toMatch(/unsupported file type/)
  })

  it('keeps the good files of a selection and names each refused one', () => {
    const r = sortFiles([f('a.pdf'), f('b.exe'), f('c.txt'), f('d.pdf')], 'screener', 2)
    expect(r.files.map((x) => x.name)).toEqual(['a.pdf', 'c.txt'])
    expect(r.refused).toEqual(['“b.exe” was not added: unsupported file type (PDF, Word or text (.txt) only).', '“d.pdf” was not added: an order holds at most 45 documents.'])
  })

  it('a row of an old draft without size or type still reads', () => {
    expect([fmtSize(undefined), typeLabel({}), typeLabel({ name: 'a.txt', type: 'other' }), typeLabel({ name: 'a.docx', type: 'word' }), fmtSize(60 * MB)]).toEqual(['', 'FILE', 'TXT', 'WORD', '60.0 MB'])
  })
})
