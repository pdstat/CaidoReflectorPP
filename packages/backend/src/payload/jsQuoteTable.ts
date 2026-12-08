// For each offset i of a script: the index of the JS string quote open before src[i], or -1
// in code position. Backslash escapes only inside a string; outside a string any of " ' `
// opens one, and only the same char closes it.
//
// Runs between quotes and escapes are found with indexOf and written with fill, both native:
// a character-by-character loop over a large inline script costs QuickJS a second per page.

const QUOTES = ['"', "'", "`"] as const;

// Next offset of `ch` at or after `from`, reusing the last answer while it is still ahead.
class NextOf {
  private at = -2;

  constructor(private readonly src: string, private readonly ch: string) {}

  from(from: number): number {
    if (this.at !== -1 && this.at < from) this.at = this.src.indexOf(this.ch, from);
    return this.at === -1 ? Infinity : this.at;
  }
}

/** Builds the quote-open table described above; it has src.length + 1 entries. */
export function buildQuoteOpenTable(src: string): Int32Array {
  const n = src.length;
  const table = new Int32Array(n + 1);
  const quotes = QUOTES.map((q) => new NextOf(src, q));
  const closers: Record<string, NextOf> = { '"': quotes[0]!, "'": quotes[1]!, "`": quotes[2]! };
  const backslash = new NextOf(src, "\\");
  let open = -1;
  let i = 0;
  while (i < n) {
    if (open === -1) {
      const q = Math.min(quotes[0]!.from(i), quotes[1]!.from(i), quotes[2]!.from(i));
      if (q === Infinity) {
        table.fill(-1, i, n);
        i = n;
        break;
      }
      table.fill(-1, i, q + 1);
      open = q;
      i = q + 1;
      continue;
    }
    const close = closers[src[open] as string]!.from(i);
    const esc = backslash.from(i);
    if (esc < close) {
      const end = Math.min(esc + 2, n);
      table.fill(open, i, end);
      i = end;
    } else if (close !== Infinity) {
      table.fill(open, i, close + 1);
      open = -1;
      i = close + 1;
    } else {
      table.fill(open, i, n);
      i = n;
    }
  }
  table[n] = open;
  return table;
}
