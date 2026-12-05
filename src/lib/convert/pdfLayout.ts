/**
 * PDF page layout → Markdown.
 *
 * The old converter read a page line by line and ran everything together, so
 * a two-column grid of cards, or a contents table, came out as one long line.
 * This rebuilds the page the way a reader sees it:
 *
 *  1. Runs of text (one font, one colour) are put into lines by their baseline,
 *     and each line is cut into pieces where there is a wide gap.
 *  2. The page is cut into bands across its width where there is clear space
 *     between them. In each band, clear vertical channels mark the columns.
 *  3. Bands with the same columns, one under another, are a grid: a table, one
 *     cell per block (cards, outlines, price lists…). A band whose columns hold
 *     short pieces (numbers, names, page numbers) is a table one row per line.
 *     Columns of long, wrapping lines are newspaper columns, read one after the
 *     other.
 *  4. In running text, a line that fills the column and carries on in the same
 *     font joins the next; anything else (a change of size or weight, a short
 *     line, a gap) keeps its line break, so cards and addresses keep their
 *     shape.
 *  5. Headings come from sizes measured over the whole document: the common
 *     size is the body; larger, rarer sizes are headings, grouped into at most
 *     three levels. Text inside tables is never a heading, and a short capital
 *     label just above a heading ("CATEGORY 01 / 26") stays a label.
 *  6. Bold, italic and colour are kept (colour as a small HTML tag, which the
 *     editor folds away), and panels with their own background are kept as a
 *     coloured box.
 *
 * Pure functions on positioned text: pdf.ts reads the PDF and the colours.
 * Kept identical to the copy in the Windows app. Change one, copy it across.
 */

export interface Run {
  text: string
  x0: number
  x1: number
  /** Baseline, measured down the page. */
  base: number
  size: number
  bold: boolean
  italic: boolean
  /** Text colour as #rrggbb, when it is a real colour (not black or grey). */
  color?: string | null
  /** Background behind the run as #rrggbb, when known. */
  bg?: string | null
  /** The page another part of the PDF this run links to. */
  link?: number | null
}

/** Part of a line between wide gaps. */
interface Piece {
  runs: Run[]
  x0: number
  x1: number
  top: number
  bottom: number
  base: number
  size: number
}

type Column = { x0: number; x1: number }

interface Band {
  pieces: Piece[]
  top: number
  bottom: number
  columns: Column[]
}

/** A part of the page, ready to write. */
export type Section =
  | { kind: 'flow'; pieces: Piece[]; bg: string | null }
  | { kind: 'columns'; columns: Piece[][]; bg: string | null }
  | { kind: 'table'; rows: Piece[][][]; bg: string | null }

export interface PageLayout {
  sections: Section[]
  top: number[]
}

/* ------------------------------------------------------------ helpers */

const median = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

const topOf = (r: Run): number => r.base - r.size * 0.82
const bottomOf = (r: Run): number => r.base + r.size * 0.22

function pieceOf(runs: Run[]): Piece {
  return {
    runs,
    x0: Math.min(...runs.map((r) => r.x0)),
    x1: Math.max(...runs.map((r) => r.x1)),
    top: Math.min(...runs.map(topOf)),
    bottom: Math.max(...runs.map(bottomOf)),
    base: Math.max(...runs.map((r) => r.base)),
    size: Math.max(...runs.map((r) => r.size))
  }
}

export const pieceText = (p: Piece): string => joinRuns(p.runs.map((r) => r.text))

function joinRuns(texts: string[]): string {
  let out = ''
  for (const t of texts) {
    if (out && !/\s$/.test(out) && !/^\s/.test(t)) out += ' '
    out += t
  }
  return out.replace(/\s+/g, ' ').trim()
}

/* ------------------------------------------------------------ 1. lines and pieces */

/** Runs → lines (by baseline) → pieces (cut at wide gaps), top to bottom. */
export function piecesOf(runs: Run[]): Piece[][] {
  const sorted = [...runs].filter((r) => r.text.trim()).sort((a, b) => a.base - b.base || a.x0 - b.x0)
  const lines: Run[][] = []
  for (const r of sorted) {
    const line = lines[lines.length - 1]
    if (line) {
      const base = median(line.map((x) => x.base))
      const small = Math.min(r.size, ...line.map((x) => x.size))
      if (Math.abs(r.base - base) <= Math.max(1.5, small * 0.45)) {
        line.push(r)
        continue
      }
    }
    lines.push([r])
  }
  return lines.map((line) => {
    const byX = [...line].sort((a, b) => a.x0 - b.x0)
    const pieces: Run[][] = []
    for (const r of byX) {
      const cur = pieces[pieces.length - 1]
      const prev = cur?.[cur.length - 1]
      const gap = prev ? r.x0 - prev.x1 : 0
      if (cur && gap <= Math.max(6, Math.min(r.size, prev!.size) * 1.0)) cur.push(r)
      else pieces.push([r])
    }
    return pieces.map(pieceOf)
  })
}

/* ------------------------------------------------------------ 2. bands and columns */

/** Clear vertical channels between pieces: the columns of a band. */
function columnsOf(pieces: Piece[], size: number): Column[] {
  const spans = pieces.map((p) => [p.x0, p.x1] as [number, number]).sort((a, b) => a[0] - b[0])
  const cols: Column[] = []
  const gutter = Math.max(9, size * 1.2)
  for (const [a, b] of spans) {
    const last = cols[cols.length - 1]
    if (last && a - last.x1 < gutter) last.x1 = Math.max(last.x1, b)
    else cols.push({ x0: a, x1: b })
  }
  return cols
}

function bandsOf(lines: Piece[][], bodySize: number): Band[] {
  const bands: Band[] = []
  for (const line of lines) {
    const top = Math.min(...line.map((p) => p.top))
    const bottom = Math.max(...line.map((p) => p.bottom))
    const size = Math.max(...line.map((p) => p.size))
    const band = bands[bands.length - 1]
    // A clear gap of more than about a line's height starts a new band (big
    // display lines, like a title over two lines, allow for their own size).
    const lastSize = band ? Math.max(...band.pieces.filter((p) => p.bottom >= band.bottom - 1).map((p) => p.size)) : 0
    if (band && top - band.bottom < Math.max(4, Math.min(size, bodySize) * 1.15, Math.min(size, lastSize) * 0.6, Math.max(size, lastSize) * 0.4)) {
      band.pieces.push(...line)
      band.bottom = Math.max(band.bottom, bottom)
      continue
    }
    bands.push({ pieces: [...line], top, bottom, columns: [] })
  }
  for (const b of bands) b.columns = columnsOf(b.pieces, median(b.pieces.map((p) => p.size)))
  return bands
}

const centre = (p: Piece): number => (p.x0 + p.x1) / 2

/** The column (index) a piece sits in. */
function columnIndex(cols: Column[], p: Piece): number {
  const c = centre(p)
  let best = 0
  let dist = Infinity
  cols.forEach((col, i) => {
    const d = c < col.x0 ? col.x0 - c : c > col.x1 ? c - col.x1 : 0
    if (d < dist) {
      dist = d
      best = i
    }
  })
  return best
}

/** Do two bands share their column layout (the later one may fill fewer columns)? */
function sameGrid(grid: Column[], cols: Column[], oneLine = false): boolean {
  if (grid.length < 2 || !cols.length) return false
  // Each of the band's columns must sit under exactly one column of the grid
  // (a row may leave cells empty: an odd last card, a sparse table).
  const under = (c: Column): number => grid.filter((g) => Math.min(c.x1, g.x1) - Math.max(c.x0, g.x0) > -4 || Math.abs(g.x0 - c.x0) < 12).length
  if (!cols.every((c) => under(c) === 1)) return false
  // Two of the band's columns under the same grid column would merge cells.
  const owners = cols.map((c) => grid.findIndex((g) => Math.min(c.x1, g.x1) - Math.max(c.x0, g.x0) > -4 || Math.abs(g.x0 - c.x0) < 12))
  // A band with one piece of text joins only a wide table, as a sparse row.
  return new Set(owners).size === owners.length && (cols.length >= 2 || (grid.length >= 3 && oneLine))
}

/** Is a band a table with one row per line (short cells: numbers, names, page numbers)? */
function lineTable(band: Band): boolean {
  const cols = band.columns
  if (cols.length < 2) return false
  const perCol: Piece[][] = cols.map(() => [])
  for (const p of band.pieces) perCol[columnIndex(cols, p)].push(p)
  if (rowsOfBand(band).length < 2) return false
  // In a list-like table every column keeps one style all the way down (the
  // numbers, the names, the page numbers). A card changes style line by line
  // (its title, then its text), so it is one cell, not several rows.
  const styleOf = (p: Piece): string => `${Math.round(p.size)}:${p.runs.every((r) => r.bold) ? 'b' : ''}`
  const uniform = perCol.every((c) => new Set(c.map(styleOf)).size <= 1)
  return uniform && (cols.length >= 3 || perCol.every((c, k) => fill(c, cols[k]) < 0.6))
}

/** Rows of a single band, split where every column has clear space. */
function rowsOfBand(band: Band): Piece[][] {
  const lines = [...band.pieces].sort((a, b) => a.top - b.top)
  const rows: Piece[][] = []
  let bottom = -Infinity
  for (const p of lines) {
    const row = rows[rows.length - 1]
    if (row && p.top - bottom < Math.max(1.5, p.size * 0.5)) {
      row.push(p)
      bottom = Math.max(bottom, p.bottom)
    } else {
      rows.push([p])
      bottom = p.bottom
    }
  }
  return rows
}

/** How much of its column a typical line fills: running text fills it. */
function fill(pieces: Piece[], col: Column): number {
  const w = Math.max(1, col.x1 - col.x0)
  return median(pieces.map((p) => (p.x1 - p.x0) / w))
}

/** A page's sections, in reading order. */
export function layoutPage(runs: Run[], bodySize: number): PageLayout {
  const lines = piecesOf(runs)
  const bands = bandsOf(lines, bodySize)
  const sections: Section[] = []
  const tops: number[] = []
  let i = 0
  while (i < bands.length) {
    const band = bands[i]
    // Bands below with the same columns make one grid.
    let j = i + 1
    // The grid's columns widen as rows join it (a long name in a later row).
    const grid = band.columns.map((c) => ({ ...c }))
    if (band.columns.length >= 2) {
      while (j < bands.length && bands[j].top - bands[j - 1].bottom < Math.max(40, bodySize * 6) && sameGrid(grid, bands[j].columns, linesOf(bands[j].pieces).length === 1)) {
        for (const c of bands[j].columns) {
          const g = grid.find((x) => Math.min(c.x1, x.x1) - Math.max(c.x0, x.x0) > -4 || Math.abs(x.x0 - c.x0) < 12)!
          g.x0 = Math.min(g.x0, c.x0)
          g.x1 = Math.max(g.x1, c.x1)
        }
        j++
      }
    }
    const group = bands.slice(i, j)
    tops.push(band.top)
    const cols = j > i + 1 ? grid : band.columns
    const bg = commonBg(group.flatMap((b) => b.pieces))
    if (cols.length >= 2 && group.length >= 2) {
      // A grid: each band is a row (or, in a list-like band, each line), each column a cell.
      const rows = group.flatMap((b) => {
        const parts = lineTable({ ...b, columns: cols }) ? rowsOfBand(b) : [b.pieces]
        return parts.map((row) => {
          const cells: Piece[][] = cols.map(() => [])
          for (const p of row) cells[columnIndex(cols, p)].push(p)
          return cells
        })
      })
      sections.push({ kind: 'table', rows, bg })
    } else if (cols.length >= 2) {
      const perCol: Piece[][] = cols.map(() => [])
      for (const p of band.pieces) perCol[columnIndex(cols, p)].push(p)
      const rows = rowsOfBand(band)
      if (lineTable(band)) {
        // A table, one row per line (contents lists, price lists…).
        sections.push({
          kind: 'table',
          rows: rows.map((row) => {
            const cells: Piece[][] = cols.map(() => [])
            for (const p of row) cells[columnIndex(cols, p)].push(p)
            return cells
          }),
          bg
        })
      } else {
        // Newspaper columns, or a single line spread across the page.
        sections.push({ kind: 'columns', columns: perCol, bg })
      }
    } else {
      sections.push({ kind: 'flow', pieces: band.pieces, bg })
    }
    i = j
  }
  return { sections, top: tops }
}

/** The background most of a section's letters sit on, when it is a panel's own colour. */
function commonBg(pieces: Piece[]): string | null {
  const counts = new Map<string, number>()
  let total = 0
  for (const p of pieces)
    for (const r of p.runs) {
      total += r.text.length
      if (r.bg) counts.set(r.bg, (counts.get(r.bg) ?? 0) + r.text.length)
    }
  let best: string | null = null
  let n = 0
  for (const [k, v] of counts) if (v > n) [best, n] = [k, v]
  // Only when it is behind most of the text: a coloured pill is not a panel.
  return best && n >= total * 0.6 ? best : null
}

/** Two colours that look alike. */
export function nearColour(a: string | null | undefined, b: string | null | undefined, tolerance = 24): boolean {
  if (!a || !b) return a === b
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16))
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16))
  return Math.abs(pa[0] - pb[0]) + Math.abs(pa[1] - pb[1]) + Math.abs(pa[2] - pb[2]) < tolerance
}

/* ------------------------------------------------------------ 5. headings */

export interface HeadingScale {
  body: number
  /** Font size → heading level (1 for the title, 2, 3, 4). */
  level: (size: number, bold: boolean) => number
}

/**
 * Sizes measured over the document. The body is the size most text is in.
 * Larger sizes used on few lines are headings: sizes within about a quarter of
 * each other are one level, the biggest level first.
 */
export function headingScale(samples: Array<{ size: number; chars: number; inTable: boolean; pages: number; bold?: boolean }>, pageCount: number): HeadingScale {
  const weight = new Map<number, number>()
  for (const s of samples) {
    const k = Math.round(s.size * 2) / 2
    weight.set(k, (weight.get(k) ?? 0) + s.chars)
  }
  let body = 10
  let most = -1
  for (const [k, v] of weight) if (v > most) [body, most] = [k, v]
  // Heading sizes: noticeably bigger than the body, outside tables, and not on
  // so many lines that they are a running style (card titles, labels).
  // A size only a little bigger than the body counts when its lines are bold
  // and short (numbered section titles in a report: 12pt over 10pt).
  const lineCount = new Map<number, number>()
  const boldCount = new Map<number, number>()
  for (const s of samples) {
    if (s.inTable) continue
    const k = Math.round(s.size * 2) / 2
    if (k < body * 1.1) continue
    lineCount.set(k, (lineCount.get(k) ?? 0) + 1)
    if (s.bold && s.chars <= 80) boldCount.set(k, (boldCount.get(k) ?? 0) + 1)
  }
  const sizes = [...lineCount.entries()]
    .filter(([k, n]) => n <= Math.max(6, pageCount * 2.5) && (k >= body * 1.25 || (boldCount.get(k) ?? 0) >= n * 0.6))
    .map(([k]) => k)
    .sort((a, b) => b - a)
  // Group sizes into levels: a size within 20% of the next bigger one is the
  // same level (a long chapter title set a little smaller to fit).
  const levels: number[][] = []
  for (const s of sizes) {
    const cur = levels[levels.length - 1]
    if (cur && s >= cur[cur.length - 1] * 0.8 && s >= cur[0] * 0.7) cur.push(s)
    else levels.push([s])
  }
  const levelOf = new Map<number, number>()
  levels.slice(0, 3).forEach((group, i) => group.forEach((s) => levelOf.set(s, i + 2)))
  return {
    body,
    level: (size, bold) => {
      const k = Math.round(size * 2) / 2
      const l = levelOf.get(k)
      if (!l) return 0
      // A regular-weight line only a little bigger than the body is emphasis, not a heading.
      if (!bold && size < body * 1.6) return 0
      return l
    }
  }
}

/* ------------------------------------------------------------ 4/6. writing Markdown */

const MD_SPECIAL = /([\\`*_[\]<>])/g

function escapeText(t: string, inTable: boolean): string {
  let s = t.replace(MD_SPECIAL, (m) => (m === '<' ? '&lt;' : m === '>' ? '&gt;' : `\\${m}`))
  if (inTable) s = s.replace(/\|/g, '\\|')
  return s
}

/** Runs written with their bold, italic and colour; neighbours in the same style share one mark. */
export function runsToMarkdown(runs: Run[], opts: { inTable?: boolean; plain?: boolean; panel?: string | null } = {}): string {
  type Span = { text: string; bold: boolean; italic: boolean; color: string | null; bg: string | null; link: number | null }
  const spans: Span[] = []
  for (const r of runs) {
    // A coloured pill behind a few words ("SECTION I") keeps its colour.
    const bg = !opts.plain && r.bg && !nearColour(r.bg, opts.panel ?? null) ? r.bg : null
    const s: Span = { text: r.text, bold: !opts.plain && r.bold, italic: !opts.plain && r.italic, color: opts.plain ? null : (r.color ?? null), bg, link: r.link ?? null }
    const last = spans[spans.length - 1]
    if (last && last.bold === s.bold && last.italic === s.italic && last.color === s.color && last.bg === s.bg && last.link === s.link) last.text = joinRuns([last.text, s.text])
    else spans.push({ ...s, text: s.text.replace(/\s+/g, ' ').trim() })
  }
  const parts = spans
    .filter((s) => s.text)
    .map((s) => {
      let out = escapeText(s.text, !!opts.inTable)
      if (s.italic) out = `*${out}*`
      if (s.bold) out = `**${out}**`
      if (s.bg) {
        const fg = s.color ?? (luminance(s.bg) < 0.45 ? '#ffffff' : null)
        out = `<span style="background:${s.bg}${fg ? `;color:${fg}` : ''}">${out}</span>`
      } else if (s.color) out = `<span style="color:${s.color}">${out}</span>`
      if (s.link) out = `[${out}](#page-${s.link})`
      return out
    })
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/** Group pieces of one column into lines (by baseline), top to bottom. */
function linesOf(pieces: Piece[]): Piece[][] {
  const sorted = [...pieces].sort((a, b) => a.base - b.base || a.x0 - b.x0)
  const lines: Piece[][] = []
  for (const p of sorted) {
    const line = lines[lines.length - 1]
    if (line && Math.abs(line[0].base - p.base) <= Math.max(1.5, p.size * 0.45)) line.push(p)
    else lines.push([p])
  }
  return lines.map((l) => l.sort((a, b) => a.x0 - b.x0))
}

interface TextLine {
  runs: Run[]
  x0: number
  x1: number
  top: number
  bottom: number
  size: number
  bold: boolean
}

function textLines(pieces: Piece[]): TextLine[] {
  return linesOf(pieces).map((ps) => {
    const runs = ps.flatMap((p) => p.runs)
    const sized = runs.filter((r) => r.text.trim())
    // The line's size is the size most of its letters are in.
    const bySize = new Map<number, number>()
    for (const r of sized) bySize.set(r.size, (bySize.get(r.size) ?? 0) + r.text.length)
    let size = sized[0]?.size ?? 10
    let n = -1
    for (const [k, v] of bySize) if (v > n) [size, n] = [k, v]
    return {
      runs,
      x0: Math.min(...ps.map((p) => p.x0)),
      x1: Math.max(...ps.map((p) => p.x1)),
      top: Math.min(...ps.map((p) => p.top)),
      bottom: Math.max(...ps.map((p) => p.bottom)),
      size: Math.max(...ps.map((p) => p.size)),
      bold: sized.every((r) => r.bold)
    }
  })
}

const styleOf = (l: TextLine): string => `${Math.round(l.size * 2)}:${l.bold ? 'b' : ''}`

/**
 * Lines → paragraphs. A line joins the one before it when it carries on the
 * same text: same size and weight, close below it, and the line before filled
 * its column (it wrapped). Otherwise the break is kept.
 */
function paragraphs(lines: TextLine[], colWidth: number): TextLine[][] {
  const out: TextLine[][] = []
  for (const l of lines) {
    const para = out[out.length - 1]
    const prev = para?.[para.length - 1]
    if (prev) {
      const gap = l.top - prev.bottom
      const wrapped = prev.x1 - prev.x0 >= colWidth * 0.72
      if (styleOf(prev) === styleOf(l) && gap < prev.size * 0.9 && wrapped) {
        para.push(l)
        continue
      }
      // Same block, but a new line of its own (a card's title, then its text).
      // In running text in one style, a short line ends its paragraph instead.
      const runningText = styleOf(prev) === styleOf(l) && para.length >= 2 && para.slice(0, -1).every((x) => x.x1 - x.x0 >= colWidth * 0.72)
      if (gap < prev.size * 0.9 && !runningText) {
        ;(para as TextLine[] & { breaks?: number[] }).breaks ??= []
        ;(para as TextLine[] & { breaks?: number[] }).breaks!.push(para.length)
        para.push(l)
        continue
      }
    }
    out.push([l])
  }
  return out
}

/** A paragraph's text: wrapped lines joined with a space, kept breaks as line breaks. */
function paragraphText(para: TextLine[], sep: string, opts: { inTable?: boolean; plain?: boolean; panel?: string | null } = {}): string {
  const breaks = new Set((para as TextLine[] & { breaks?: number[] }).breaks ?? [])
  // Wrapped lines are one run of text (one colour tag, not one per line).
  const groups: Run[][] = []
  para.forEach((l, i) => {
    if (i === 0 || breaks.has(i)) groups.push([...l.runs])
    else groups[groups.length - 1].push(...l.runs)
  })
  const texts = groups
    .map((g) => runsToMarkdown(g, opts))
    .filter(Boolean)
    .map((t) => (opts.inTable ? t : lineStart(t)))
  // List items each start their own line (no forced line break before them).
  let out = ''
  texts.forEach((t, i) => {
    out += i === 0 ? t : /^(- |\d+[.)] )/.test(t) && !opts.inTable ? `\n${t}` : `${sep}${t}`
  })
  return out
}

/**
 * The start of a line of text: a bullet (•, ▪, –) becomes a Markdown list
 * item; anything else that Markdown would read as a heading or quote
 * ("# Shows 48") is kept as text.
 */
function lineStart(t: string): string {
  return t.replace(/^[•●▪◦‣∙·–]\s*/, '- ').replace(/^(#{1,6}(?=\s|$)|>)/, '\\$1')
}

export interface WriteContext {
  scale: HeadingScale
  /** Headings found, for the caller's contents (level, text). */
  headings: Array<{ level: number; text: string }>
  /** The first page shows the title: its biggest line is the document title. */
  titlePage?: boolean
  titleDone?: boolean
  /** Pages in the PDF: a number in a contents table up to this is a page. */
  pageCount?: number
}

const isLabel = (text: string): boolean => text.length <= 40 && text === text.toUpperCase() && /[A-Z]/.test(text) && text.split(/\s+/).length <= 5

function writeFlow(pieces: Piece[], ctx: WriteContext, out: string[], ground: string | null): void {
  if (!pieces.length) return
  const lines = textLines(pieces)
  const colWidth = Math.max(...lines.map((l) => l.x1)) - Math.min(...lines.map((l) => l.x0))
  // Headings first: a run of heading lines in the same size is one heading.
  let i = 0
  const body: TextLine[] = []
  const flushBody = (): void => {
    for (const para of paragraphs(body.splice(0), colWidth)) {
      const t = paragraphText(para, '\\\n', { panel: ground })
      if (t) out.push(t)
    }
  }
  while (i < lines.length) {
    const l = lines[i]
    const plain = joinRuns(l.runs.map((r) => r.text))
    let level = ctx.scale.level(l.size, l.bold) || (l.size >= ctx.scale.body * 2.2 ? 2 : 0)
    // On a cover, only the title is a heading: the rest is display text.
    if (ctx.titlePage && ctx.titleDone) level = 0
    if (ctx.titlePage && !ctx.titleDone && level) level = 1
    // A short capital label right above a bigger heading is a label, not a heading.
    if (level && isLabel(plain)) {
      const next = lines[i + 1]
      const nextLevel = next ? ctx.scale.level(next.size, next.bold) : 0
      if (next && nextLevel && nextLevel < level && next.top - l.bottom < l.size * 3) level = 0
    }
    if (level && plain.length <= 140) {
      flushBody()
      const group = [l]
      while (i + 1 < lines.length && Math.max(lines[i + 1].size, l.size) / Math.min(lines[i + 1].size, l.size) < 1.15 && lines[i + 1].top - group[group.length - 1].bottom < l.size * 0.8) {
        group.push(lines[++i])
      }
      const text = group.map((g) => runsToMarkdown(g.runs, { plain: true })).join(' ')
      const plainText = group.map((g) => joinRuns(g.runs.map((r) => r.text))).join(' ')
      const lvl = level
      if (ctx.titlePage) ctx.titleDone = true
      ctx.headings.push({ level: lvl, text: plainText })
      // A heading that links to a page (from a contents page) keeps its link.
      const link = group.flatMap((g) => g.runs).find((r) => r.link)?.link
      const color = group.flatMap((g) => g.runs).find((r) => r.color)?.color
      let body2 = link ? `[${text}](#page-${link})` : text
      if (color) body2 = `<span style="color:${color}">${body2}</span>`
      out.push(`${'#'.repeat(lvl)} ${body2}`)
      i++
      continue
    }
    body.push(l)
    i++
  }
  flushBody()
}

function cellText(pieces: Piece[], panel: string | null): string {
  if (!pieces.length) return ''
  const lines = textLines(pieces)
  const w = Math.max(...lines.map((l) => l.x1)) - Math.min(...lines.map((l) => l.x0))
  return paragraphs(lines, w)
    .map((p) => paragraphText(p, '<br>', { inTable: true, panel }))
    .filter(Boolean)
    .join('<br><br>')
}

/** One section written: its Markdown blocks and the panel colour behind them (if any). */
export interface Written {
  blocks: string[]
  bg: string | null
}

/** Writes one section as Markdown blocks. */
export function writeSection(s: Section, ctx: WriteContext, pageBg: string | null): Written {
  const panel = s.bg && !nearColour(s.bg, pageBg) ? s.bg : null
  const ground = panel ?? pageBg
  const blocks: string[] = []
  {
    if (s.kind === 'flow') writeFlow(s.pieces, ctx, blocks, ground)
    else if (s.kind === 'columns' && s.columns.every((c) => linesOf(c).length <= 1) && s.columns.every((c) => !c.length || !ctx.scale.level(Math.max(...c.map((p) => p.size)), c.every((p) => p.runs.every((r) => r.bold))))) {
      // One line spread across the page (a label, a title, a note on the right): one line here too.
      blocks.push(
        s.columns
          .filter((c) => c.length)
          .map((c) => runsToMarkdown(c.flatMap((p) => p.runs), { panel: ground }))
          .join(' · ')
      )
    } else if (s.kind === 'columns') for (const col of s.columns) writeFlow(col, ctx, blocks, ground)
    else {
      const rows = s.rows.map((r) => {
        const cells = r.map((c) => cellText(c, ground))
        // A contents table: a title followed by its page number opens that page.
        const plain = r.map((c) => c.map(pieceText).join(' ').trim())
        for (let k = 1; k < cells.length; k++) {
          const n = /^\d{1,4}$/.test(plain[k]) ? Number(plain[k]) : 0
          let t = k - 1
          while (t >= 0 && !plain[t]) t--
          if (n >= 1 && ctx.pageCount && n <= ctx.pageCount && t >= 0 && /[A-Za-z]{3}/.test(plain[t]) && !cells[t].includes('](#')) {
            cells[t] = `[${cells[t]}](#page-${n})`
          }
        }
        return cells
      })
      // Drop columns that are empty all the way down.
      const keep = rows[0].map((_, c) => rows.some((r) => r[c]))
      const clean = rows.map((r) => r.filter((_, c) => keep[c])).filter((r) => r.some(Boolean))
      const width = clean[0]?.length ?? 0
      if (!width) return { blocks, bg: panel }
      if (width === 1) {
        for (const r of clean) blocks.push(r[0].replace(/<br>/g, '\\\n'))
      } else {
        // The first row is the header when it is bold and the rest is not.
        const allBold = (c: Piece[]): boolean => c.length > 0 && c.every((p) => p.runs.every((r) => r.bold))
        const filled = s.rows[0].filter((c) => c.length)
        const headRow = filled.length >= 2 && filled.every(allBold) && s.rows.length > 1 && s.rows.slice(1).filter((r) => r.filter((c) => c.length).every(allBold)).length < (s.rows.length - 1) / 2
        const head = headRow ? clean[0] : clean[0].map(() => '')
        const bodyRows = headRow ? clean.slice(1) : clean
        const line = (cells: string[]): string => `| ${cells.map((c) => c || ' ').join(' | ')} |`
        blocks.push([line(head), `|${head.map(() => ' --- ').join('|')}|`, ...bodyRows.map(line)].join('\n'))
      }
    }
  }
  return { blocks, bg: panel }
}

/**
 * Sections in order, with neighbours on the same panel colour sharing one
 * coloured box (not a box per paragraph).
 */
export function joinSections(parts: Array<Written | string>): string[] {
  const out: string[] = []
  let open: string | null = null
  const close = (): void => {
    if (open) out.push('</div>')
    open = null
  }
  for (const p of parts) {
    if (typeof p === 'string') {
      close()
      out.push(p)
      continue
    }
    if (!p.blocks.length) continue
    if (p.bg !== open) {
      close()
      if (p.bg) {
        // The text colour goes with the panel, so a light panel stays readable in the dark theme too.
        const dark = luminance(p.bg) < 0.45
        out.push(`<div class="pdf-panel" style="background:${p.bg};color:${dark ? '#fff' : '#1f2937'}">`)
        open = p.bg
      }
    }
    out.push(...p.blocks)
  }
  close()
  return out
}

export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16)
  const r = (n >> 16) & 255
  const g = (n >> 8) & 255
  const b = n & 255
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
}

/**
 * Running heads and footers: text in the top or bottom strip of the page that
 * repeats on many pages. At the foot, the same words with different numbers
 * count as the same footer ("Page 3", "Page 4"); at the top only the very same
 * text does, so a label such as "CATEGORY 01 / 26" above each chapter stays.
 */
export interface Margins {
  foot: Set<string>
  head: Set<string>
}

const marginKey = (t: string): string => t.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase()
const exactKey = (t: string): string => t.replace(/\s+/g, ' ').trim().toLowerCase()

export function repeatedMargins(pages: Array<{ runs: Run[]; height: number }>): Margins {
  const foot = new Map<string, number>()
  const head = new Map<string, number>()
  for (const p of pages) {
    const f = new Set<string>()
    const h = new Set<string>()
    for (const line of piecesOf(p.runs)) {
      for (const piece of line) {
        const t = pieceText(piece)
        if (piece.bottom >= p.height * 0.92) f.add(marginKey(t))
        else if (piece.top <= p.height * 0.08) h.add(exactKey(t))
      }
    }
    for (const k of f) foot.set(k, (foot.get(k) ?? 0) + 1)
    for (const k of h) head.set(k, (head.get(k) ?? 0) + 1)
  }
  const min = Math.max(3, Math.ceil(pages.length * 0.3))
  const keep = (m: Map<string, number>): Set<string> => new Set([...m].filter(([, n]) => n >= min).map(([k]) => k))
  return { foot: keep(foot), head: keep(head) }
}

/** Removes running heads and footers; a page number in the footer takes its whole line with it. */
export function withoutMargins(runs: Run[], height: number, m: Margins): Run[] {
  const drop = new Set<Run>()
  for (const line of piecesOf(runs)) {
    const atFoot = line.filter((p) => p.bottom >= height * 0.92)
    const pageNumber = atFoot.some((p) => /^\d{1,4}$/.test(pieceText(p)))
    for (const piece of line) {
      const t = pieceText(piece)
      if (piece.bottom >= height * 0.92) {
        if (pageNumber || m.foot.has(marginKey(t))) piece.runs.forEach((r) => drop.add(r))
      } else if (piece.top <= height * 0.08) {
        if (m.head.has(exactKey(t)) || /^\d{1,4}$/.test(t)) piece.runs.forEach((r) => drop.add(r))
      }
    }
  }
  return runs.filter((r) => !drop.has(r))
}
