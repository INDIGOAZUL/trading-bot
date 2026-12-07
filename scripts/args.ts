/** Tiny --key=value parser so the scripts need no extra dependency. */
export function parseArgs(argv: string[] = process.argv.slice(2)): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of argv) {
    const m = /^--([^=]+)=(.*)$/.exec(a);
    if (!m) throw new Error(`Bad argument "${a}". Use --key=value`);
    out[m[1]!] = m[2]!;
  }
  return out;
}

export const dataFile = (symbol: string, interval: string) => `data/${symbol.toUpperCase()}-${interval}.json`;
