// Upload validation for order documents. Pure and dependency-free (unit-tested
// without storage or a database). Nothing here trusts what the browser says a
// file is: the name is display metadata, reduced to a safe basename; the type
// is decided from the file's own leading bytes and must agree with the name's
// extension; the size is counted as the bytes arrive. The database re-checks
// the name, kind and type (order_documents, document_begin_upload).

export class FileRejected extends Error {
  constructor(status, message) { super(message); this.status = status }
}

export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024        // matches the UI and order_documents.size_bytes

export const KINDS = ['client', 'screener', 'examiner', 'title_search', 'supplementary', 'commitment', 'check', 'message']

const PDF = 'application/pdf'
const DOC = 'application/msword'
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const JPEG = 'image/jpeg', PNG = 'image/png', TIFF = 'image/tiff'

// Extension -> the one content type a file with that name may be.
const BY_EXTENSION = { pdf: PDF, doc: DOC, docx: DOCX, jpg: JPEG, jpeg: JPEG, png: PNG, tif: TIFF, tiff: TIFF }
// What each kind accepts (the portal's own upload widgets: PDF/Word everywhere,
// images for client attachments, PDF for the generated title commitment, PDF or
// image for the scan of a client's check).
const ACCEPTS = {
  client: [PDF, DOC, DOCX, JPEG, PNG, TIFF],
  message: [PDF, DOC, DOCX, JPEG, PNG, TIFF],   // a message attachment (section 15)
  screener: [PDF, DOC, DOCX], examiner: [PDF, DOC, DOCX], title_search: [PDF, DOC, DOCX], supplementary: [PDF, DOC, DOCX],
  commitment: [PDF],
  check: [PDF, JPEG, PNG, TIFF],
}

// The browser's name for the file -> a safe display name. Only the last path
// segment is kept; control characters, separators and reserved characters are
// refused rather than rewritten, so what is stored is what the user chose.
export function cleanFilename(raw) {
  if (typeof raw !== 'string') throw new FileRejected(400, 'a file name is required')
  const name = raw.normalize('NFC').trim()
  if (!name || name.length > 200) throw new FileRejected(400, 'the file name must be 1 to 200 characters')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f/\\:*?"<>|]/.test(name) || /^\./.test(name) || name.includes('..')) {
    throw new FileRejected(400, 'the file name contains characters that are not allowed')
  }
  return name
}

// The kind and name of an upload -> the content type it must turn out to be.
export function expectedType(kind, filename) {
  if (!KINDS.includes(kind)) throw new FileRejected(400, 'unknown document kind')
  const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(filename) || [])[1]?.toLowerCase()
  const type = ext && BY_EXTENSION[ext]
  if (!type || !ACCEPTS[kind].includes(type)) {
    throw new FileRejected(415, kind === 'client' || kind === 'message'
      ? 'only PDF, Word (.doc, .docx) or image (.jpg, .png, .tif) files are accepted'
      : kind === 'commitment' ? 'the title commitment must be a PDF'
        : kind === 'check' ? 'the check scan must be a PDF or an image (.jpg, .png, .tif)'
          : 'only PDF or Word (.doc, .docx) files are accepted')
  }
  return type
}

// The type a file's first bytes prove it to be, or null. A .docx is a ZIP
// package; that it is a Word document is confirmed from its entry names as the
// bytes stream past (wordMarkers).
const SIGNATURES = [
  [PDF, [0x25, 0x50, 0x44, 0x46, 0x2d]],                                  // %PDF-
  [DOC, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]],                // OLE2 compound file
  [DOCX, [0x50, 0x4b, 0x03, 0x04]],                                       // ZIP local file header
  [JPEG, [0xff, 0xd8, 0xff]],
  [PNG, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  [TIFF, [0x49, 0x49, 0x2a, 0x00]],
  [TIFF, [0x4d, 0x4d, 0x00, 0x2a]],
]
export const HEAD_BYTES = 8
export function sniffType(head) {
  for (const [type, sig] of SIGNATURES) {
    if (head.length >= sig.length && sig.every((b, i) => head[i] === b)) return type
  }
  return null
}

// The head must prove the expected type -- a renamed executable, HTML page or
// archive is refused before a single byte is stored.
export function checkHead(head, expected) {
  if (!head.length) throw new FileRejected(400, 'the file is empty')
  const actual = sniffType(head)
  if (actual !== expected) throw new FileRejected(415, 'the file content does not match its type (only genuine PDF, Word or image files are accepted)')
}

// Streaming search for the entry names every Word package carries. Keeps only a
// short tail between chunks, so memory stays constant.
const WORD_MARKERS = ['[Content_Types].xml', 'word/document.xml'].map((s) => Buffer.from(s, 'latin1'))
export function wordMarkers() {
  const found = new Set()
  const keep = Math.max(...WORD_MARKERS.map((m) => m.length)) - 1
  let tail = Buffer.alloc(0)
  return {
    feed(chunk) {
      if (found.size === WORD_MARKERS.length) return
      const buf = Buffer.concat([tail, chunk])
      WORD_MARKERS.forEach((m, i) => { if (!found.has(i) && buf.includes(m)) found.add(i) })
      tail = buf.subarray(Math.max(0, buf.length - keep))
    },
    complete: () => found.size === WORD_MARKERS.length,
  }
}

// Safe Content-Disposition for a download: ASCII fallback plus RFC 5987 name.
export function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}
