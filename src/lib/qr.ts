import qrcode from 'qrcode-generator';

/**
 * The QR code of a text, as rows of dark (true) and light modules, its quiet zone included.
 * Expects ASCII / percent-encoded strings (such as `weblatex://pair?...`): `qrcode-generator`
 * truncates non-ASCII code points in Byte mode.
 */
export function qrModules(text: string, quiet = 4): boolean[][] {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const inside = (i: number): boolean => i >= 0 && i < n;
  return Array.from({ length: n + 2 * quiet }, (_, r) =>
    Array.from({ length: n + 2 * quiet }, (_, c) => {
      const [row, col] = [r - quiet, c - quiet];
      return inside(row) && inside(col) ? qr.isDark(row, col) : false;
    }),
  );
}

export function qrSvg(text: string): string {
  const rows = qrModules(text);
  const path = rows
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')))
    .join('');
  const n = rows.length;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges">` +
    `<rect width="${n}" height="${n}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`
  );
}

/** The QR code for a terminal, two rows of modules a line, black on white whatever its theme. */
export function qrTerminal(text: string): string {
  const rows = qrModules(text, 2);
  const lines: string[] = [];
  for (let y = 0; y < rows.length; y += 2) {
    const line = (rows[y] as boolean[])
      .map((top, x) => {
        const bottom = rows[y + 1]?.[x] ?? false;
        return top ? (bottom ? '█' : '▀') : bottom ? '▄' : ' ';
      })
      .join('');
    lines.push(`\x1b[38;5;16;48;5;231m${line}\x1b[0m`);
  }
  return `${lines.join('\n')}\n`;
}
