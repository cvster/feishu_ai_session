import { Lexer, type Token, type Tokens } from 'marked';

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
    const { header, rows } = token as Tokens.Table;
    if (!rows.length) continue;
    parts.push(source.slice(offset, start), rows.map(row => row.map((cell, index) => {
      const label = header[index]?.text || `第 ${index + 1} 列`;
      return `${index === 0 ? '' : '- '}${label}：${cell.text || '—'}`;
    }).join('\n')).join('\n\n'), '\n\n');
    offset = cursor;
  }
  return parts.length ? parts.join('') + source.slice(offset) : content;
}
