import type { GraphRow } from "../lib/commitGraph";

const colors = ["var(--git-renamed)", "var(--git-conflicted)", "var(--git-added)", "var(--git-modified)", "var(--git-deleted)"];
const paint = (index: number) => colors[index % colors.length];
const position = (lane: number) => 8 + lane * 13;

export function CommitRail({ row, head, width: lanes }: { row: GraphRow; head?: boolean; width: number }) {
  const center = position(row.lane);
  const color = paint(row.lane);
  const width = 16 + (lanes - 1) * 13;
  return <svg className="scm-rail" width={width} height="48" viewBox={`0 0 ${width} 48`} preserveAspectRatio="none"
    aria-hidden="true" fill="none" strokeWidth="1.8">
    {row.rails.map(rail => <path key={rail.from} d={`M${position(rail.from)} 0v48`} stroke={paint(rail.color)} />)}
    {row.incoming && <path d={`M${center} 0V24`} stroke={color} />}
    {row.edges.map((edge, index) => <path key={index} stroke={paint(edge.color)}
      d={`M${center} 24C${center} 36 ${position(edge.to)} 33 ${position(edge.to)} 48`} />)}
    {head && <circle cx={center} cy="24" r="6.4" stroke={color} strokeWidth="1.3" />}
    <circle cx={center} cy="24" r="3.6" stroke={color} fill={row.edges.length > 1 ? "var(--surface)" : color} />
  </svg>;
}
