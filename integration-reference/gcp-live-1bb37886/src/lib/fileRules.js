// Which files may be added to an order, by document kind, said before anything
// is sent. The server decides again from the file itself (services/api/src/
// fileCheck.js holds the same table) and the database a third time.
const MB = 1024 * 1024
const DOCS = ['pdf', 'doc', 'docx', 'txt'], IMAGES = ['jpg', 'jpeg', 'png', 'tif', 'tiff']
const MIME = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', tif: 'image/tiff', tiff: 'image/tiff',
}
const STAFF = { ext: DOCS, mb: 100, what: 'PDF, Word or text (.txt)' }
const RULES = {
  client: { ext: [...DOCS, ...IMAGES], mb: 100, what: 'PDF, Word, text (.txt) or image' },
  screener: STAFF, examiner: STAFF, title_search: STAFF, supplementary: STAFF,
  message: { ext: ['pdf', 'doc', 'docx', ...IMAGES], mb: 25, what: 'PDF, Word or image' },
  check: { ext: ['pdf', ...IMAGES], mb: 25, what: 'PDF or image' },
  commitment: { ext: ['pdf'], mb: 25, what: 'PDF' },
}
// The server stores at most 50 documents per order; this leaves room for the
// commitment and for messages.
export const MAX_FILES_PER_ORDER = 45

const extOf = (name) => (/\.([a-z0-9]+)$/i.exec(name || '')?.[1] || '').toLowerCase()

export const maxBytesFor = (kind) => RULES[kind].mb * MB
/** For <input accept>. */
export const acceptsFor = (kind) => [...RULES[kind].ext.map(e => `.${e}`), ...new Set(RULES[kind].ext.map(e => MIME[e]))].join(',')
/** "PDF, Word or text (.txt) · up to 100 MB each" */
export const describeRules = (kind) => `${RULES[kind].what} · up to ${RULES[kind].mb} MB each`

/** Why this file cannot be added, or null. */
export function fileRefusal(file, kind) {
  const rule = RULES[kind]
  if (!rule || !rule.ext.includes(extOf(file?.name))) return `unsupported file type${rule ? ` (${rule.what} only)` : ''}`
  if (!file.size) return 'the file is empty'
  if (file.size > rule.mb * MB) return `the file is larger than ${rule.mb} MB`
  return null
}

/** Picked or dropped files -> the ones to add, and each refused one with its reason. */
export function sortFiles(list, kind, room = Infinity) {
  const files = [], refused = []
  for (const file of Array.from(list || [])) {
    const why = fileRefusal(file, kind) || (files.length >= room ? `an order holds at most ${MAX_FILES_PER_ORDER} documents` : null)
    if (why) refused.push(`“${file.name}” was not added: ${why}.`)
    else files.push(file)
  }
  return { files, refused }
}

export const fmtSize = (bytes) => (!(bytes > 0) ? '' : bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)
/** What a file row shows as its type: PDF, WORD, TXT, PNG… */
export const typeLabel = (file) => ((file?.type && file.type !== 'other' ? file.type : extOf(file?.name)) || 'file').toUpperCase()
