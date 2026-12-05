/**
 * PDF → Markdown using pdf.js (Mozilla's engine, the one Firefox ships).
 *
 * Reading: every piece of text with its position, size, font (bold, italic)
 * and the PDF's own links; with a canvas, each page is also drawn once so the
 * colour of the text and of the panel behind it can be read off the picture.
 * Layout (columns, grids, tables, line breaks, headings) is pdfLayout.ts.
 */
/*
 * Pinned to pdfjs-dist 4.x deliberately. Version 6 calls
 * `Uint8Array.prototype.toHex`, a very recent proposal method that Electron
 * 33's Chromium 130 does not implement, so PDFs fail with
 * "hashOriginal.toHex is not a function". Revisit when Electron is upgraded.
 */
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url'
import type { ConvertResult } from './types'
import { titleFrom, tidy } from './normalise'
import { pageBreakLine, pageNumberLine, pageSizeLine } from './pageNotes'
import { tidyContents } from './contents'
import { canExtractImages, extractPageImages, type PageImage } from './pdfImages'
import { headingScale, joinSections, layoutPage, nearColour, repeatedMargins, withoutMargins, writeSection, type PageLayout, type Run, type Written, type WriteContext } from './pdfLayout'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

type PdfDoc = Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>
type PdfPage = Awaited<ReturnType<PdfDoc['getPage']>>

/** A link inside the PDF: its area (y measured down) and the page it opens. */
interface PdfLink {
  x0: number
  x1: number
  top: number
  bottom: number
  page: number
}

/** The page number (1-based) a PDF destination points at, or null. */
async function destPage(doc: PdfDoc, dest: unknown): Promise<number | null> {
  try {
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest
    if (!Array.isArray(explicit) || !explicit.length) return null
    const ref = explicit[0]
    if (typeof ref === 'number') return ref + 1
    if (ref && typeof ref === 'object') return (await doc.getPageIndex(ref as never)) + 1
  } catch {
    /* a broken link: left as plain text */
  }
  return null
}

/** The links on a page that open another page of the same PDF. */
async function pageLinks(doc: PdfDoc, page: PdfPage, height: number): Promise<PdfLink[]> {
  const out: PdfLink[] = []
  const annots = (await page.getAnnotations().catch(() => [])) as Array<{ subtype?: string; dest?: unknown; rect?: number[] }>
  for (const a of annots) {
    if (a.subtype !== 'Link' || !a.dest || !a.rect) continue
    const target = await destPage(doc, a.dest)
    if (!target) continue
    const [x0, y0, x1, y1] = a.rect
    out.push({ x0: Math.min(x0, x1), x1: Math.max(x0, x1), top: height - Math.max(y0, y1), bottom: height - Math.min(y0, y1), page: target })
  }
  return out
}

/** The PDF's bookmarks as a nested list of links to their pages. */
async function outlineList(doc: PdfDoc): Promise<string[]> {
  const outline = (await doc.getOutline().catch(() => null)) as Array<{ title: string; dest: unknown; items?: unknown[] }> | null
  if (!outline?.length) return []
  const lines: string[] = []
  const walk = async (items: Array<{ title: string; dest: unknown; items?: unknown[] }>, depth: number): Promise<void> => {
    for (const it of items) {
      const title = String(it.title ?? '').replace(/\s+/g, ' ').trim()
      if (!title) continue
      const page = await destPage(doc, it.dest)
      lines.push(`${'  '.repeat(depth)}- ${page ? `[${title.replace(/([[\]\\])/g, '\\$1')}](#page-${page})` : title}`)
      if (it.items?.length && depth < 2) await walk(it.items as typeof items, depth + 1)
    }
  }
  await walk(outline, 0)
  return lines
}

/* ------------------------------------------------------------ colours */

interface Pixels {
  data: Uint8ClampedArray
  w: number
  h: number
  scale: number
}

const COLOUR_SCALE = 1.5

/** The page drawn once, to read colours from. Null where there is no canvas. */
async function drawPage(page: PdfPage): Promise<Pixels | null> {
  if (typeof document === 'undefined') return null
  try {
    const viewport = page.getViewport({ scale: COLOUR_SCALE })
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(viewport.width)
    canvas.height = Math.ceil(viewport.height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    await page.render({ canvasContext: ctx, viewport }).promise
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
    canvas.width = canvas.height = 0
    return { data: img.data, w: img.width, h: img.height, scale: COLOUR_SCALE }
  } catch {
    return null
  }
}

const hex = (r: number, g: number, b: number): string => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`
const dist = (a: number[], b: number[]): number => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])

/** The most common colour among some pixels (rounded so near shades count together). */
function modeColour(px: Pixels, points: Array<[number, number]>): number[] | null {
  const counts = new Map<number, { n: number; sum: number[] }>()
  for (const [x, y] of points) {
    if (x < 0 || y < 0 || x >= px.w || y >= px.h) continue
    const i = (y * px.w + x) * 4
    const c = [px.data[i], px.data[i + 1], px.data[i + 2]]
    const k = ((c[0] >> 3) << 10) | ((c[1] >> 3) << 5) | (c[2] >> 3)
    const e = counts.get(k) ?? { n: 0, sum: [0, 0, 0] }
    e.n++
    e.sum[0] += c[0]
    e.sum[1] += c[1]
    e.sum[2] += c[2]
    counts.set(k, e)
  }
  let best: { n: number; sum: number[] } | null = null
  for (const e of counts.values()) if (!best || e.n > best.n) best = e
  return best ? best.sum.map((v) => v / best!.n) : null
}

/** A real colour (blue, red…), not black, white or a grey. */
function chromatic(c: number[]): boolean {
  const max = Math.max(...c)
  const min = Math.min(...c)
  return max > 60 && (max - min) / max > 0.45
}

/** Reads the colour of a run's letters and of what is behind them. */
function colourRun(px: Pixels, r: Run): void {
  const s = px.scale
  const x0 = Math.floor(r.x0 * s)
  const x1 = Math.ceil(r.x1 * s)
  const y0 = Math.floor((r.base - r.size * 0.75) * s)
  const y1 = Math.ceil((r.base + r.size * 0.1) * s)
  if (x1 <= x0 || y1 <= y0) return
  // Behind: a ring just outside the letters.
  const ring: Array<[number, number]> = []
  for (let x = x0 - 3; x <= x1 + 3; x += 2) ring.push([x, y0 - 3], [x, y1 + 3])
  for (let y = y0; y <= y1; y += 2) ring.push([x0 - 3, y], [x1 + 3, y])
  const bg = modeColour(px, ring)
  if (!bg) return
  r.bg = hex(bg[0], bg[1], bg[2])
  // The letters: the pixels furthest from the background.
  let far = 0
  const inside: number[][] = []
  for (let y = y0; y <= y1; y++) {
    if (y < 0 || y >= px.h) continue
    for (let x = x0; x <= x1; x++) {
      if (x < 0 || x >= px.w) continue
      const i = (y * px.w + x) * 4
      const c = [px.data[i], px.data[i + 1], px.data[i + 2]]
      const d = dist(c, bg)
      if (d > 60) inside.push(c)
      if (d > far) far = d
    }
  }
  const ink = inside.filter((c) => dist(c, bg) >= far * 0.75)
  if (!ink.length) return
  const avg = [0, 1, 2].map((k) => ink.reduce((a, c) => a + c[k], 0) / ink.length)
  r.color = chromatic(avg) ? hex(avg[0], avg[1], avg[2]) : null
}

/** The colour most of the page is. */
function pageBackground(px: Pixels): string | null {
  const pts: Array<[number, number]> = []
  for (let y = 4; y < px.h; y += 9) for (let x = 4; x < px.w; x += 9) pts.push([x, y])
  const c = modeColour(px, pts)
  return c ? hex(c[0], c[1], c[2]) : null
}

/** Two backgrounds that look the same (white and nearly white). */
const sameShade = (a: string | null | undefined, b: string | null | undefined): boolean => {
  if (!a || !b) return a === b
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16))
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16))
  return dist(pa, pb) < 18
}

/* ------------------------------------------------------------ reading a page */

interface FontInfo {
  bold: boolean
  italic: boolean
}

function fontOf(page: PdfPage, name: string, cache: Map<string, FontInfo>): FontInfo {
  const hit = cache.get(name)
  if (hit) return hit
  let info: FontInfo = { bold: false, italic: false }
  try {
    const f = page.commonObjs.get(name) as { name?: string; bold?: boolean; black?: boolean; italic?: boolean } | undefined
    const n = String(f?.name ?? '').replace(/^[A-Z]{6}\+/, '')
    info = {
      // "Medi" is TeX's Times bold (NimbusRomNo9L-Medi); "Bd" a common short form.
      bold: !!f?.bold || !!f?.black || /bold|black|heavy|semibold|demi|medi(?!um)|[-,]bd\b|\bbd\b/i.test(n),
      italic: !!f?.italic || /italic|oblique/i.test(n)
    }
  } catch {
    /* not loaded: regular */
  }
  cache.set(name, info)
  return info
}

async function readRuns(page: PdfPage, height: number, links: PdfLink[]): Promise<Run[]> {
  // The operator list loads the fonts, so their names (Helvetica-Bold…) can be read.
  await page.getOperatorList().catch(() => undefined)
  const content = await page.getTextContent()
  const fonts = new Map<string, FontInfo>()
  const runs: Run[] = []
  for (const item of content.items) {
    if (!('str' in item) || !item.str.trim()) continue
    const t = item.transform
    // Turned text (a spine, a vertical label) is decoration here.
    if (Math.abs(t[1]) > Math.abs(t[0]) * 0.2 || Math.abs(t[2]) > Math.abs(t[3]) * 0.2) continue
    const size = Math.hypot(t[2], t[3]) || Math.abs(t[3]) || 10
    if (size < 2) continue
    const x0 = t[4]
    const width = Number((item as { width?: number }).width) || item.str.length * size * 0.5
    const base = height - t[5]
    const font = fontOf(page, item.fontName, fonts)
    const run: Run = { text: item.str, x0, x1: x0 + width, base, size, bold: font.bold, italic: font.italic }
    const link = links.find((l) => base >= l.top - 2 && base <= l.bottom + 2 && Math.min(run.x1, l.x1) - Math.max(run.x0, l.x0) > Math.min(10, width * 0.4))
    if (link) run.link = link.page
    runs.push(run)
  }
  return runs
}

/**
 * `images`: take the pictures out too, each placed where it sits on its page
 * (pdfImages.ts). On unless turned off, and only where there is a canvas.
 */
export async function convertPdf(bytes: Uint8Array, fileName: string, options: { images?: boolean } = {}): Promise<ConvertResult> {
  const withImages = options.images !== false && canExtractImages()
  const doc = await pdfjs.getDocument({ data: bytes, useWorkerFetch: false }).promise

  type PageData = { runs: Run[]; height: number; width: number; bg: string | null; images: PageImage[] }
  const pages: PageData[] = []
  let emptyPages = 0
  let anyLinks = false

  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n)
    const v = page.getViewport({ scale: 1 })
    const links = await pageLinks(doc, page, v.height)
    if (links.length) anyLinks = true
    const runs = await readRuns(page, v.height, links)
    let bg: string | null = null
    if (runs.length) {
      const px = await drawPage(page)
      if (px) {
        bg = pageBackground(px)
        for (const r of runs) colourRun(px, r)
      }
    }
    // pdfImages gives each picture's top as minus its PDF height; here y is
    // measured down from the top of the page, like the text.
    const images = (withImages ? await extractPageImages(page).catch(() => []) : []).map((i) => ({ ...i, y: v.height + i.y }))
    if (!runs.length) emptyPages++
    pages.push({ runs, height: v.height, width: v.width, bg, images })
    page.cleanup()
  }

  if (emptyPages === doc.numPages) {
    await doc.cleanup()
    return {
      ok: false,
      code: 'SCANNED_PDF',
      error: 'No selectable text found. This looks like a scanned PDF — it needs image OCR rather than text extraction.'
    }
  }

  // Running heads and footers (the page number line included) come out: the
  // page number is written once, small, at each page's foot.
  const repeated = repeatedMargins(doc.numPages >= 3 ? pages : [])
  for (const p of pages) {
    p.runs = withoutMargins(p.runs, p.height, repeated)
    // A run's background that matches the page is no background.
    for (const r of p.runs) if (nearColour(r.bg, p.bg) || nearColour(r.bg, '#ffffff', 30)) r.bg = null
  }

  // A first page that is a cover (its biggest text much bigger than the
  // biggest text on a typical later page) gives the document its title.
  const maxOf = (p: PageData): number => Math.max(0, ...p.runs.map((r) => r.size))
  const laterMax = [...pages.slice(1).map(maxOf)].sort((a, b) => a - b)[Math.floor((pages.length - 1) / 2)] ?? 0
  // A cover also carries little text, and the document has pages after it.
  const charsOf = (p: PageData): number => p.runs.reduce((a, r) => a + r.text.length, 0)
  const laterChars = [...pages.slice(1).map(charsOf)].sort((a, b) => a - b)[Math.floor((pages.length - 1) / 2)] ?? 0
  const coverTitle = pages.length >= 3 && maxOf(pages[0]) > laterMax * 1.15 && charsOf(pages[0]) < laterChars * 0.7

  // The body size, roughly, to lay the pages out; then the heading sizes,
  // measured over everything outside tables (and outside the cover).
  const sizes = pages.flatMap((p) => p.runs.flatMap((r) => Array<number>(Math.min(40, r.text.length)).fill(Math.round(r.size * 2) / 2)))
  const bodyGuess = mode(sizes) ?? 10
  const layouts: PageLayout[] = pages.map((p) => layoutPage(p.runs, bodyGuess))
  const samples: Array<{ size: number; chars: number; inTable: boolean; pages: number; bold: boolean }> = []
  layouts.forEach((l, index) => {
    if (index === 0 && coverTitle) return
    for (const s of l.sections) {
      const pieces = s.kind === 'flow' ? s.pieces : s.kind === 'columns' ? s.columns.flat() : s.rows.flat(2)
      for (const p of pieces)
        samples.push({
          size: Math.max(...p.runs.map((r) => r.size)),
          chars: p.runs.reduce((a, r) => a + r.text.length, 0),
          inTable: s.kind === 'table',
          pages: 1,
          bold: p.runs.every((r) => r.bold)
        })
    }
  })
  const scale = headingScale(samples, doc.numPages)

  const parts: string[] = []
  if (!coverTitle) parts.push(`# ${titleFrom(fileName)}`)
  const first = pages[0]
  parts.push(pageSizeLine(first.width, first.height))

  // Without its own contents links, the PDF's bookmarks become a contents
  // list at the top. Each entry opens the page it points at.
  // After a cover, the contents go under it, as in a printed book.
  const contents: string[] = []
  if (!anyLinks && doc.numPages > 1) {
    const list = await outlineList(doc)
    if (list.length) contents.push('## Contents', list.join('\n'))
  }
  if (!coverTitle) parts.push(...contents)

  // Seen on three pages or more at the same place: a logo, not content.
  const placeOf = (i: PageImage): string => `${i.fingerprint}@${Math.round(i.y / 20)}`
  const seen = new Map<string, number>()
  for (const p of pages) for (const f of new Set(p.images.map(placeOf))) seen.set(f, (seen.get(f) ?? 0) + 1)
  let pictures = 0

  const ctx: WriteContext = { scale, headings: [], pageCount: doc.numPages }
  pages.forEach((p, index) => {
    const images = p.images.filter((i) => (seen.get(placeOf(i)) ?? 0) < 3)
    const layout = layouts[index]
    if (!layout.sections.length && !images.length) return
    if (index > 0) parts.push(pageBreakLine(index + 1))
    ctx.titlePage = index === 0 && coverTitle
    // A page with its own colour (a dark cover) is a coloured box as a whole,
    // and the panels on it are measured against that colour.
    const colouredPage = !!p.bg && !nearColour(p.bg, '#ffffff', 30)
    const ground = colouredPage ? p.bg : '#ffffff'
    const pageParts: Array<Written | string> = []
    // Pictures go in before the first section below their top edge.
    let next = 0
    layout.sections.forEach((s, k) => {
      while (next < images.length && images[next].y <= layout.top[k]) {
        pictures++
        pageParts.push(`![Picture ${pictures}](${images[next].dataUrl})`)
        next++
      }
      pageParts.push(writeSection(s, ctx, ground))
    })
    while (next < images.length) {
      pictures++
      pageParts.push(`![Picture ${pictures}](${images[next++].dataUrl})`)
    }
    const body = joinSections(pageParts)
    if (colouredPage && body.length) {
      const dark = luminanceOf(p.bg!) < 0.45
      parts.push(`<div class="pdf-panel pdf-page-colour" style="background:${p.bg};color:${dark ? '#fff' : '#1f2937'}">`, ...body, '</div>')
    } else parts.push(...body)
    if (doc.numPages > 1) parts.push(pageNumberLine(index + 1))
    if (index === 0 && coverTitle) parts.push(...contents)
  })

  const pageCount = doc.numPages
  await doc.cleanup()

  return {
    ok: true,
    // Contents entries without a PDF link still open their chapter, by name.
    markdown: tidyContents(tidy(parts)),
    meta: { pages: pageCount, emptyPages, ...(pictures ? { pictures } : {}) }
  }
}

function mode(xs: number[]): number | null {
  const m = new Map<number, number>()
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1)
  let best: number | null = null
  let n = -1
  for (const [k, v] of m) if (v > n) [best, n] = [k, v]
  return best
}

function luminanceOf(h: string): number {
  const n = parseInt(h.slice(1), 16)
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255
}
