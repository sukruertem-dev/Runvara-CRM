// ICU MessageFormat, the part the app uses (P11a, NFR-09): `{name}`, `{n, plural, =0 {…} one {…} other {…}}` with
// `#` for the number, and `{x, select, a {…} other {…}}`; nested freely. Literal braces are quoted: `'{x}'`. Plural categories come from Intl.PluralRules
// of the language, numbers are formatted with Intl.NumberFormat. A syntax error throws (the catalogue test catches it).

export type MessageVars = Record<string, string | number>;

type Node = string | { arg: string } | { arg: string; kind: 'plural' | 'select'; offset: number; options: Record<string, Node[]> };

class Parser {
  private i = 0;
  constructor(private readonly src: string) {}

  parse(): Node[] {
    const nodes = this.nodes(false);
    if (this.i < this.src.length) throw new SyntaxError(`unexpected "}" at ${String(this.i)} in "${this.src}"`);
    return nodes;
  }

  private nodes(inner: boolean): Node[] {
    const out: Node[] = [];
    let text = '';
    while (this.i < this.src.length) {
      const ch = this.src.charAt(this.i);
      if (ch === '}' && inner) break;
      if (ch === '}') throw new SyntaxError(`unbalanced "}" in "${this.src}"`);
      if (ch === "'" && this.src.charAt(this.i + 1) === "'") { text += "'"; this.i += 2; continue; }
      // ICU quoting: an apostrophe before a brace starts literal text up to the next apostrophe ('{' shows "{").
      if (ch === "'" && (this.src.charAt(this.i + 1) === '{' || this.src.charAt(this.i + 1) === '}')) {
        const end = this.src.indexOf("'", this.i + 1);
        if (end < 0) throw new SyntaxError(`unclosed quote in "${this.src}"`);
        text += this.src.slice(this.i + 1, end);
        this.i = end + 1;
        continue;
      }
      if (ch === '{') {
        if (text) out.push(text);
        text = '';
        out.push(this.argument());
        continue;
      }
      text += ch;
      this.i += 1;
    }
    if (text) out.push(text);
    return out;
  }

  private word(): string {
    const m = /^\s*([^\s,{}]+)\s*/.exec(this.src.slice(this.i));
    if (!m?.[1]) throw new SyntaxError(`expected a name at ${String(this.i)} in "${this.src}"`);
    this.i += m[0].length;
    return m[1];
  }

  private argument(): Node {
    this.i += 1;
    const arg = this.word();
    if (this.src.charAt(this.i) === '}') { this.i += 1; return { arg }; }
    if (this.src.charAt(this.i) !== ',') throw new SyntaxError(`expected "," or "}" after ${arg} in "${this.src}"`);
    this.i += 1;
    const kind = this.word();
    if (kind !== 'plural' && kind !== 'select') throw new SyntaxError(`unsupported argument type "${kind}" in "${this.src}"`);
    if (this.src.charAt(this.i) !== ',') throw new SyntaxError(`expected "," after ${kind} in "${this.src}"`);
    this.i += 1;
    let offset = 0;
    const options: Record<string, Node[]> = {};
    for (;;) {
      const m = /^\s*/.exec(this.src.slice(this.i));
      this.i += m?.[0].length ?? 0;
      if (this.src.charAt(this.i) === '}') { this.i += 1; break; }
      const key = this.word();
      if (key.startsWith('offset:')) { offset = Number(key.slice(7)); continue; }
      if (this.src.charAt(this.i) !== '{') throw new SyntaxError(`expected "{" after ${key} in "${this.src}"`);
      this.i += 1;
      options[key] = this.nodes(true);
      if (this.src.charAt(this.i) !== '}') throw new SyntaxError(`unclosed option ${key} in "${this.src}"`);
      this.i += 1;
    }
    if (!options.other) throw new SyntaxError(`${kind} needs an "other" option in "${this.src}"`);
    return { arg, kind, offset, options };
  }
}

const cache = new Map<string, Node[]>();
export function parseMessage(src: string): Node[] {
  let n = cache.get(src);
  if (!n) {
    n = new Parser(src).parse();
    cache.set(src, n);
  }
  return n;
}

/** Argument names a message uses (for the catalogue's tr/en parity check). */
export function messageArgs(src: string): string[] {
  const names = new Set<string>();
  const walk = (nodes: Node[]): void => {
    for (const n of nodes) {
      if (typeof n === 'string') continue;
      names.add(n.arg);
      if ('options' in n) for (const o of Object.values(n.options)) walk(o);
    }
  };
  walk(parseMessage(src));
  return [...names].sort();
}

export function formatMessage(src: string, vars: MessageVars | undefined, locale: string): string {
  const plural = new Intl.PluralRules(locale);
  const number = new Intl.NumberFormat(locale);
  const render = (nodes: Node[], hash: string | null): string => nodes.map((n) => {
    if (typeof n === 'string') return hash === null ? n : n.replaceAll('#', hash);
    const v = vars?.[n.arg];
    if (!('options' in n)) return v === undefined ? `{${n.arg}}` : String(v);
    if (n.kind === 'select') return render(n.options[String(v)] ?? n.options.other ?? [], hash);
    const count = typeof v === 'number' ? v : Number(v);
    const exact = n.options[`=${String(count)}`];
    if (exact) return render(exact, number.format(count));
    const cat = Number.isFinite(count) ? plural.select(count - n.offset) : 'other';
    return render(n.options[cat] ?? n.options.other ?? [], Number.isFinite(count) ? number.format(count - n.offset) : String(v));
  }).join('');
  return render(parseMessage(src), null);
}
