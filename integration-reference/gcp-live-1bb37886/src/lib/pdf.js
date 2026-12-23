// What the commitment and the invoice PDFs share: pdfmake, loaded only when a
// document is made (it is ~2 MB with its fonts), and the brand mark.

// The font pack exports the virtual file system as the module default.
export async function pdfMakeInstance() {
  const [{ default: pdfMake }, fonts] = await Promise.all([
    import('pdfmake/build/pdfmake'),
    import('pdfmake/build/vfs_fonts'),
  ])
  pdfMake.vfs = fonts.default || fonts.vfs || fonts
  return pdfMake
}

/**
 * A document as a PDF file; rejects when it cannot be made. Not pdfmake's own
 * getBlob(): that one never answers when making the document fails.
 */
export async function pdfBlob(definition) {
  const doc = (await pdfMakeInstance()).createPdf(definition).getStream()
  return new Promise((resolve, reject) => {
    const parts = []
    doc.on('data', part => parts.push(part))
    doc.on('error', reject)
    doc.on('end', () => resolve(new Blob(parts, { type: 'application/pdf' })))
    doc.end()
  })
}

// The official brand mark (public/logo-horizontal.png) as a data URI, which is what
// pdfmake needs to embed a picture. Kept once read, so the ~190KB PNG never bloats
// the app bundle. A document whose mark cannot be read has a text wordmark instead.
let logo = null
export async function brandLogo() {
  if (logo) return logo
  try {
    const res = await fetch('/logo-horizontal.png')
    const blob = await res.blob()
    if (!res.ok || !blob.type.startsWith('image/')) throw new Error(`logo ${res.status} ${blob.type}`)
    logo = await new Promise((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(r.result)
      r.onerror = () => reject(r.error)
      r.readAsDataURL(blob)
    })
  } catch { return null }
  return logo
}
