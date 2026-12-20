import { GLYPH_SIZE, agentGlyph, initialsFor, senderAvatarColor } from './avatar';

export type AvatarKind = 'human' | 'agent' | 'unknown';

// One avatar for every place a sender shows (timeline rows, room list, roster).
// Human: round, initials from the name. Agent: rounded square with a generated glyph.
// Unknown (outside the loaded roster): round, neutral fill, initials, claiming nothing.
export function SenderAvatar({ endpointId, name, kind }: { endpointId: string; name?: string; kind: AvatarKind }) {
  const color = kind === 'unknown' ? undefined : senderAvatarColor(endpointId);
  if (kind === 'agent') {
    const glyph = agentGlyph(endpointId);
    return (
      <span className="sender-avatar" data-sender-kind="agent" data-color={color} aria-hidden="true">
        <svg className="agent-glyph" viewBox={`0 0 ${GLYPH_SIZE} ${GLYPH_SIZE}`} shapeRendering="crispEdges" focusable="false">
          {glyph.flatMap((row, y) =>
            row.map((on, x) => (on ? <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} /> : null)),
          )}
        </svg>
      </span>
    );
  }
  return (
    <span className="sender-avatar" data-sender-kind={kind} data-color={color} aria-hidden="true">
      {initialsFor(name, endpointId)}
    </span>
  );
}
