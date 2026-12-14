import { Lexer, type Token } from 'marked';

/** Bold prose line by line, leaving code blocks and table syntax intact. */
export function boldFinalAnswer(content: string): string {
  let fence: { char: string; length: number } | undefined;
  return content.split('\n').map(line => {
    const marker = line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence = { char: marker[1]![0]!, length: marker[1]!.length };
      else if (marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      return line;
    }
    if (fence || !line.trim() || /^(?: {4}|\t)/.test(line) || /^\s*\|/.test(line) ||
      /^\s*(?:(?:[-*_]\s*){3,}|[-=:]{3,})\s*$/.test(line)) return line;
    const parts = line.match(/^(\s*(?:(?:>\s*)+)?(?:#{1,6}\s+|(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?)(.*?)(\s*)$/)!;
    const body = parts[2]!;
    if (!body) return line;
    // Remove only parsed emphasis markers; preserve literal ** in inline code.
    const plainStrong = (text: string): string => Lexer.lexInline(text).map(token =>
      token.type === 'strong' ? plainStrong(token.raw.slice(2, -2)) : token.raw).join('');
    return parts[1] + '**' + plainStrong(body) + '**' + parts[3];
  }).join('\n');
}

export function foldedAnswerPreview(content: string): string {
  const paragraphs = proseBlocks(Lexer.lex(content));
  const conclusions = paragraphs.flatMap(boldLines).map(previewText).filter(Boolean).slice(-3);
  if (!conclusions.length) {
    const fallback = previewText(paragraphs.at(-1) ?? []);
    return fallback ? clipPreview(Array.from(fallback), 150) : '展开查看完整回复';
  }

  // Give shorter paragraphs their full text, then share the remaining budget.
  const byLength = conclusions.map((text, index) => ({ chars: Array.from(text), index }))
    .sort((a, b) => a.chars.length - b.chars.length);
  const previews = [...conclusions];
  let remaining = 150;
  for (const [rank, { chars, index }] of byLength.entries()) {
    const limit = Math.floor(remaining / (byLength.length - rank));
    previews[index] = `**${clipPreview(chars, limit)}**`;
    remaining -= Math.min(chars.length, limit);
  }
  return previews.join('\n\n');
}

function previewText(tokens: Token[]): string {
  return inlineText(tokens).replace(/\s+/g, ' ').trim();
}

function clipPreview(chars: string[], limit: number): string {
  const clipped = chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : chars.join('');
  return clipped.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_~\[\]|#+.!-]/g, '\\$&');
}

function boldLines(tokens: Token[]): Token[][] {
  const lines: Token[][] = [[]];
  for (const token of tokens) {
    if (token.type === 'br') {
      lines.push([]);
    } else if (token.type === 'text' && token.raw.includes('\n')) {
      for (const [index, text] of token.raw.split(/\r?\n/).entries()) {
        if (index) lines.push([]);
        if (text) lines.at(-1)!.push({ type: 'text', raw: text, text });
      }
    } else {
      lines.at(-1)!.push(token);
    }
  }
  return lines.filter(isBoldParagraph);
}

function proseBlocks(tokens: Token[]): Token[][] {
  return tokens.flatMap(token => {
    if (token.type === 'list' && 'items' in token && Array.isArray(token.items))
      return token.items.flatMap(item => proseBlocks(item.tokens));
    if ((token.type === 'paragraph' || token.type === 'text') &&
        'tokens' in token && Array.isArray(token.tokens)) return [token.tokens];
    return [];
  });
}

function isBoldParagraph(tokens: Token[]): boolean {
  return tokens.some(token => token.type === 'strong') &&
    tokens.every(token => token.type === 'strong' || token.type === 'br' ||
      (token.type === 'text' && !token.raw.trim()));
}

function inlineText(tokens: Token[]): string {
  return tokens.map(token => {
    if (token.type === 'br') return ' ';
    if ('tokens' in token && Array.isArray(token.tokens)) return inlineText(token.tokens);
    if (['text', 'escape', 'codespan', 'image'].includes(token.type) && 'text' in token && typeof token.text === 'string') return token.text;
    return '';
  }).join('');
}
