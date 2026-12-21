import { Lexer, type Token, type Tokens } from 'marked';

function formatRows({ header, rows }: Tokens.Table): string {
  const labels = header.map((cell, index) => cell.text || `第 ${index + 1} 列`);
  const width = (text: string) => text.replace(/[^\x00-\x7f]/gu, '  ').length;
  return [`**${labels[0]}**`, ...rows.map(([title, ...cells]) => {
    const lines = [`**${title?.text || '—'}**`];
    let line = '';
    for (const [index, cell] of cells.entries()) {
      const field = `${labels[index + 1]}：${cell.text || '—'}`;
      const joined = line ? `${line} · ${field}` : field;
      if (line && width(joined) > 46) {
        lines.push(line);
        line = field;
      } else line = joined;
    }
    if (line) lines.push(line);
    return lines.join('  \n');
  })].join('\n\n');
}

/** Render reply tables as labeled rows that fit within a narrow Feishu card. */
export function inlineFeishuTables(content: string): string {
  if (!content.includes('|') || !content.includes('\n')) return content;
  const source = content.replace(/\r\n?/g, '\n');
  let tokens: Token[];
  try { tokens = Lexer.lex(source, { gfm: true }); }
  catch { return content; }
  let offset = 0, cursor = 0;
  const parts: string[] = [];
  for (const token of tokens) {
    const start = source.indexOf(token.raw, cursor);
    if (start < 0) continue;
    cursor = start + token.raw.length;
    if (token.type !== 'table') continue;
    const table = token as Tokens.Table;
    if (!table.rows.length) continue;
    parts.push(source.slice(offset, start), formatRows(table), '\n\n');
    offset = cursor;
  }
  return parts.length ? parts.join('') + source.slice(offset) : content;
}
