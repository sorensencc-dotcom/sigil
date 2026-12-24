import type { ReactNode } from 'react';

// Card text comes from any board member, agents included, so this builds React elements from a small
// Markdown subset and never touches HTML. Supported: headings, lists, checkboxes, quotes, fenced and
// inline code, bold, italic, and http(s) links. Everything else, images included, stays as typed.

// Each class excludes its own opening character and is bounded, so no input backtracks far.
const INLINE = /`([^`\n]{1,1000})`|(?<!!)\[([^[\]\n]{1,300})\]\((https?:\/\/[^\s()]{1,2000})\)|(https?:\/\/[^\s<>()`*]{1,2000})|\*\*([^*\n]{1,1000})\*\*|\*([^*\s][^*\n]{0,1000})\*/g;

/** A link to somewhere a member chose. A label that hides the address gets the host beside it. */
export function UntrustedLink({ url, label }: { url: string; label?: string | null }) {
  if (!URL.canParse(url) || !/^https?:\/\//i.test(url)) return <>{label ?? url}</>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer">
      {label && label !== url ? <>{label} <span className="link-host">({new URL(url).host})</span></> : url}
    </a>
  );
}

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    const [whole, code, label, target, bare, bold, italic] = match;
    // A full stop or comma after a bare address belongs to the sentence.
    const url = bare?.replace(/[.,;:!?'"]+$/, '');
    const key = match.index;
    if (key > at) out.push(text.slice(at, key));
    if (code !== undefined) out.push(<code key={key}>{code}</code>);
    else if (target !== undefined) out.push(<UntrustedLink key={key} url={target} label={label} />);
    else if (url !== undefined) out.push(<UntrustedLink key={key} url={url} />);
    else if (bold !== undefined) out.push(<strong key={key}>{bold}</strong>);
    else out.push(<em key={key}>{italic}</em>);
    at = key + (url ?? whole).length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

const HEADING = /^#{1,6}\s+(\S.*)$/;
const BULLET = /^\s*[-*+]\s+(\S.*)$/;
const NUMBER = /^\s*\d{1,9}[.)]\s+(\S.*)$/;
const QUOTE = /^>\s?(.*)$/;
const FENCE = /^\s*```/;
const startsBlock = (line: string) => [HEADING, BULLET, NUMBER, QUOTE, FENCE].some((pattern) => pattern.test(line));

const checkbox = (item: string) => item.replace(/^\[ \]\s/, '☐ ').replace(/^\[[xX]\]\s/, '☑ ');

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  // Consecutive lines that match, without their markers.
  const run = (pattern: RegExp) => {
    const items: string[] = [];
    for (let found; i < lines.length && (found = pattern.exec(lines[i]!)); i += 1) items.push(found[1]!);
    return items;
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const key = i;
    if (!line.trim()) i += 1;
    else if (FENCE.test(line)) {
      const start = i + 1;
      for (i = start; i < lines.length && !FENCE.test(lines[i]!);) i += 1;
      blocks.push(<pre key={key} tabIndex={0}><code>{lines.slice(start, i).join('\n')}</code></pre>);
      i += 1;
    } else if (HEADING.test(line)) {
      i += 1;
      blocks.push(<h3 key={key}>{inline(HEADING.exec(line)![1]!)}</h3>);
    } else if (BULLET.test(line)) blocks.push(<ul key={key}>{run(BULLET).map((item, n) => <li key={n}>{inline(checkbox(item))}</li>)}</ul>);
    else if (NUMBER.test(line)) blocks.push(<ol key={key} start={parseInt(line, 10)}>{run(NUMBER).map((item, n) => <li key={n}>{inline(item)}</li>)}</ol>);
    else if (QUOTE.test(line)) blocks.push(<blockquote key={key}>{inline(run(QUOTE).join('\n'))}</blockquote>);
    else {
      do i += 1; while (i < lines.length && lines[i]!.trim() && !startsBlock(lines[i]!));
      blocks.push(<p key={key}>{inline(lines.slice(key, i).join('\n'))}</p>);
    }
  }
  return <div className="markdown">{blocks}</div>;
}
