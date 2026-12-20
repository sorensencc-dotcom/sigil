// Sender avatars. People get round initials from their name; agents get a square tile with a
// symmetric 5x5 glyph generated from their endpoint id, so a bot is told apart by shape and pattern,
// never by color alone. Everything here is pure and stable for a given endpoint id.

export const AVATAR_COLORS = 6;
export const GLYPH_SIZE = 5;

// Kept as the original 31-multiplier hash so every endpoint keeps the color it already had.
export function senderAvatarColor(endpointId: string): number {
  let hash = 0;
  for (const character of endpointId) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
  return hash % AVATAR_COLORS;
}

// Two letters of the endpoint id, for a sender whose name is only its id.
export function idMonogram(endpointId: string): string {
  const id = endpointId.replace(/^ep[_-]/i, '').replace(/[^a-z0-9]/gi, '');
  const letters = id.slice(0, 2).toUpperCase();
  return letters.padEnd(2, letters[0] ?? '?');
}

// "Dana Ruiz" -> "DR", "Dana" -> "D". A name that is empty or is the endpoint id itself falls back to
// the id monogram.
export function initialsFor(name: string | undefined, endpointId: string): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed || trimmed === endpointId) return idMonogram(endpointId);
  const words = trimmed.split(/[\s_-]+/u).filter((word) => /[\p{L}\p{N}]/u.test(word));
  if (words.length === 0) return idMonogram(endpointId);
  const first = (word: string) => Array.from(word.replace(/^[^\p{L}\p{N}]+/u, ''))[0] ?? '';
  const head = words[0] ?? '';
  const tail = words.length > 1 ? (words[words.length - 1] ?? '') : '';
  const letters = first(head) + (tail ? first(tail) : '');
  return letters.toLocaleUpperCase();
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (const character of text) {
    hash ^= character.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

// murmur3 finalizer: spreads every input bit across the output, so similar ids get unlike glyphs.
function mix(value: number): number {
  let hash = value >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

const HALF = Math.ceil(GLYPH_SIZE / 2);
const MIN_CELLS = 6;
const MAX_CELLS = 17;

function glyphFrom(bits: number): boolean[][] {
  return Array.from({ length: GLYPH_SIZE }, (_, row) =>
    Array.from({ length: GLYPH_SIZE }, (_, column) => {
      const mirrored = column < HALF ? column : GLYPH_SIZE - 1 - column;
      return ((bits >>> (row * HALF + mirrored)) & 1) === 1;
    }),
  );
}

const filled = (glyph: boolean[][]) => glyph.flat().filter(Boolean).length;

// A left-right symmetric 5x5 pattern. Too sparse or too solid a pattern reads as a blob or a dot,
// so the id is rehashed with a counter until the filled count lands in range.
export function agentGlyph(endpointId: string): boolean[][] {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const glyph = glyphFrom(mix(fnv1a(attempt === 0 ? endpointId : `${endpointId}#${attempt}`)));
    const count = filled(glyph);
    if (count >= MIN_CELLS && count <= MAX_CELLS) return glyph;
  }
  // A plus sign: reached only if sixteen rehashes all miss, which no realistic id does.
  const middle = Math.floor(GLYPH_SIZE / 2);
  return Array.from({ length: GLYPH_SIZE }, (_, row) => Array.from({ length: GLYPH_SIZE }, (_, column) => row === middle || column === middle));
}
