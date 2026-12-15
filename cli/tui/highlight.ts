import { SYN } from './style.ts'
import type { Line } from './text.ts'

/**
 * Tiny zero-dependency syntax highlighter for fenced code in chat messages. Line-based with
 * block-comment state; good enough for reading snippets, not a full lexer.
 */

type Lang = { keywords: Set<string>; line: string[]; block: [string, string] | null; caseInsensitive?: boolean }

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean))

const JS = words(`const let var function return if else for while do switch case break continue new class extends
  import from export default async await try catch finally throw typeof instanceof in of interface type enum
  implements public private protected readonly static as satisfies keyof null undefined true false this super void yield declare`)
const PY = words(`def class return if elif else for while in not and or is import from as with try except finally raise
  lambda yield None True False pass break continue global nonlocal async await self match case del assert`)
const GO = words(`func package import return if else for range switch case default break continue go defer chan map
  struct interface type var const nil true false select fallthrough goto`)
const RUST = words(`fn let mut pub use mod impl trait struct enum match if else for while loop return break continue as
  ref move self Self crate super where async await dyn const static unsafe true false Some None Ok Err in type`)
const SH = words(`if then else elif fi for do done while until case esac function in return export local echo exit set
  unset source alias readonly shift cd printf read declare true false`)
const CLIKE = words(`class public private protected static final void int long short double float char bool boolean
  byte return if else for while do switch case default break continue new delete try catch finally throw throws
  import package namespace using struct union const auto template typename virtual override null nullptr true false
  this extends implements interface enum record var val fun when object data sealed open is in out`)
const RUBY = words(`def end class module if elsif else unless while until for in do return yield begin rescue ensure
  raise require nil true false self then case when attr_accessor puts`)
const SQL = words(`select from where insert into values update set delete create table drop alter join left right inner
  outer on group by order having limit offset as and or not null is in distinct union all primary key foreign
  references index view with returning case when then else end exists between like`)
const DATA = words('true false null yes no on off')

const C_LIKE = { line: ['//'], block: ['/*', '*/'] as [string, string] }
const HASH = { line: ['#'], block: null }

const LANGS: Record<string, Lang> = {}
const add = (names: string, lang: Lang) => {
  for (const n of names.split(' ')) LANGS[n] = lang
}
add('js javascript jsx mjs cjs ts typescript tsx', { keywords: JS, ...C_LIKE })
add('py python', { keywords: PY, ...HASH })
add('go golang', { keywords: GO, ...C_LIKE })
add('rs rust', { keywords: RUST, ...C_LIKE })
add('sh bash zsh shell console fish ps1 powershell', { keywords: SH, ...HASH })
add('java c h cpp cc cxx c++ hpp cs csharp kotlin kt swift scala dart php', { keywords: CLIKE, ...C_LIKE })
add('rb ruby', { keywords: RUBY, ...HASH })
add('sql psql mysql sqlite', { keywords: SQL, line: ['--'], block: ['/*', '*/'], caseInsensitive: true })
add('json jsonc json5', { keywords: DATA, ...C_LIKE })
add('yaml yml toml ini dockerfile makefile make r', { keywords: DATA, ...HASH })

/** Unlabelled fences: a permissive mix that reads fine for most snippets. */
const GENERIC: Lang = { keywords: new Set([...JS, ...PY, ...GO]), line: ['//', '#'], block: ['/*', '*/'] }

const TOKEN = /"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?|\b0x[0-9a-fA-F]+\b|\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?\b|[A-Za-z_$][\w$]*|\s+|./gu

export const isKnownLang = (lang: string) => lang.toLowerCase() in LANGS

/** Highlights the lines of one fenced block. */
export const highlightCode = (lines: readonly string[], lang: string): Line[] => {
  const def = LANGS[lang.toLowerCase()] ?? GENERIC
  let inBlock = false
  return lines.map((src) => {
    const out: Line = []
    const push = (text: string, style: string) => {
      const last = out[out.length - 1]
      if (last && last.style === style) last.text += text
      else out.push({ text, style })
    }
    let i = 0
    while (i < src.length) {
      if (inBlock) {
        const end = src.indexOf(def.block![1], i)
        if (end === -1) {
          push(src.slice(i), SYN.comment)
          return out
        }
        push(src.slice(i, end + def.block![1].length), SYN.comment)
        i = end + def.block![1].length
        inBlock = false
        continue
      }
      const rest = src.slice(i)
      if (def.block && rest.startsWith(def.block[0])) {
        inBlock = true
        continue
      }
      // `#` only starts a comment at line start or after whitespace (not `a#b`, `#include` stays a comment).
      const lineComment = def.line.find((m) => rest.startsWith(m) && (m !== '#' || i === 0 || /\s/.test(src[i - 1]!)))
      if (lineComment) {
        push(rest, SYN.comment)
        return out
      }
      TOKEN.lastIndex = i
      const tok = TOKEN.exec(src)![0]
      const first = tok[0]!
      let style: string = SYN.punct
      if (first === '"' || first === "'" || first === '`') style = SYN.string
      else if (/\d/.test(first)) style = SYN.number
      else if (/[A-Za-z_$]/.test(first)) {
        const word = def.caseInsensitive ? tok.toLowerCase() : tok
        if (def.keywords.has(word)) style = SYN.keyword
        else if (src[i + tok.length] === '(') style = SYN.fn
        else if (/^[A-Z][a-z]/.test(tok)) style = SYN.type
      }
      push(tok, style)
      i += tok.length
    }
    return out
  })
}
