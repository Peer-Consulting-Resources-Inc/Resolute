// Upload validation (services/api/src/fileCheck.js, reference ddc34f17). Pure:
// the name is display metadata reduced to a safe basename, the type comes from
// the file's own first bytes and must match the extension and the kind, a Word
// package is confirmed from its entry names as it streams, and downloads get a
// safe Content-Disposition.
import { describe, it, expect } from 'vitest'
import {
  FileRejected, MAX_DOCUMENT_BYTES, HEAD_BYTES, cleanFilename, expectedType, sniffType, checkHead, wordMarkers, contentDisposition,
} from '../src/fileCheck.js'

const PDF = 'application/pdf', DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const rejected = (fn, status) => {
  let err
  try { fn() } catch (e) { err = e }
  expect(err).toBeInstanceOf(FileRejected)
  expect(err.status).toBe(status)
}
const bytes = (...b) => Buffer.from(b)

describe('limits', () => {
  it('25 MB, the same limit as order_documents.size_bytes; 8 head bytes', () => {
    expect(MAX_DOCUMENT_BYTES).toBe(26214400)
    expect(HEAD_BYTES).toBe(8)
  })
})

describe('cleanFilename', () => {
  it('keeps a normal display name (NFC, trimmed)', () => {
    expect(cleanFilename('  Résumé deed 2026.pdf ')).toBe('Résumé deed 2026.pdf')
    expect(cleanFilename('Résumé.pdf')).toBe('Résumé.pdf')
  })
  it('refuses paths, traversal, hidden files, control and reserved characters, and bad lengths', () => {
    for (const bad of ['../etc/passwd.pdf', 'a/b.pdf', 'a\\b.pdf', 'C:evil.pdf', '.htaccess', 'a..pdf', 'x\u0000.pdf', 'x\n.pdf',
      'a*.pdf', 'a?.pdf', 'a".pdf', 'a<b>.pdf', 'a|b.pdf', '', '   ', 'x'.repeat(201), undefined, 42]) {
      rejected(() => cleanFilename(bad), 400)
    }
  })
})

describe('expectedType', () => {
  it('maps the extension to one type, case-insensitively, per kind', () => {
    expect(expectedType('client', 'scan.JPG')).toBe('image/jpeg')
    expect(expectedType('title_search', 'search.docx')).toBe(DOCX)
    expect(expectedType('commitment', 'tc.pdf')).toBe(PDF)
    expect(expectedType('check', 'check.tiff')).toBe('image/tiff')
  })
  it('an unknown kind is 400; a type the kind does not accept is 415', () => {
    rejected(() => expectedType('invoice', 'x.pdf'), 400)
    rejected(() => expectedType('commitment', 'tc.docx'), 415)
    rejected(() => expectedType('screener', 'photo.png'), 415)
    rejected(() => expectedType('check', 'check.doc'), 415)
    for (const name of ['run.exe', 'page.html', 'noext', 'archive.zip', 'x.pdf.exe']) rejected(() => expectedType('client', name), 415)
  })
})

describe('sniffType / checkHead', () => {
  it('recognises each accepted signature', () => {
    expect(sniffType(Buffer.from('%PDF-1.7'))).toBe(PDF)
    expect(sniffType(bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1))).toBe('application/msword')
    expect(sniffType(bytes(0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0))).toBe(DOCX)
    expect(sniffType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg')
    expect(sniffType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('image/png')
    expect(sniffType(bytes(0x49, 0x49, 0x2a, 0x00))).toBe('image/tiff')
    expect(sniffType(bytes(0x4d, 0x4d, 0x00, 0x2a))).toBe('image/tiff')
    expect(sniffType(Buffer.from('<html>'))).toBe(null)
  })
  it('the head must prove the expected type; empty is 400, anything else 415', () => {
    expect(() => checkHead(Buffer.from('%PDF-1.7'), PDF)).not.toThrow()
    rejected(() => checkHead(Buffer.alloc(0), PDF), 400)
    rejected(() => checkHead(Buffer.from('<html><script>'), PDF), 415)        // a web page renamed .pdf
    rejected(() => checkHead(bytes(0x4d, 0x5a, 0x90, 0x00), PDF), 415)          // a Windows executable
    rejected(() => checkHead(Buffer.from('%PDF-1.7'), 'image/png'), 415)        // a real PDF named .png
    rejected(() => checkHead(Buffer.from('%PD'), PDF), 415)                      // too short to prove anything
  })
})

describe('wordMarkers', () => {
  it('finds both Word entry names, even split across chunks', () => {
    const w = wordMarkers()
    w.feed(Buffer.from('PK\x03\x04....[Content_Ty', 'latin1'))
    expect(w.complete()).toBe(false)
    w.feed(Buffer.from('pes].xml....word/docu', 'latin1'))
    w.feed(Buffer.from('ment.xml....', 'latin1'))
    expect(w.complete()).toBe(true)
  })
  it('a ZIP that is not a Word package never completes', () => {
    const w = wordMarkers()
    w.feed(Buffer.from('PK\x03\x04 mimetype application/epub+zip [Content_Types].xml', 'latin1'))
    expect(w.complete()).toBe(false)
  })
})

describe('contentDisposition', () => {
  it('always an attachment, with an ASCII fallback and the exact name in RFC 5987 form', () => {
    expect(contentDisposition('deed.pdf')).toBe(`attachment; filename="deed.pdf"; filename*=UTF-8''deed.pdf`)
    const h = contentDisposition('Résumé déed.pdf')
    expect(h).toBe(`attachment; filename="R_sum_ d_ed.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%20d%C3%A9ed.pdf`)
    expect(h).not.toMatch(/[\r\n]/)
  })
})
