type Vertex = { oid: string; parents: string[] };
type Rail = { from: number; to: number; color: number };
export type GraphRow = { lane: number; incoming: boolean; rails: Rail[]; edges: Rail[]; width: number };

export function commitGraph(commits: Vertex[]): GraphRow[] {
  const lanes: (string | null)[] = [];
  const allocate = (oid: string) => {
    const free = lanes.indexOf(null);
    const lane = free < 0 ? lanes.length : free;
    lanes[lane] = oid;
    return lane;
  };
  return commits.map(({ oid, parents }) => {
    const active = lanes.indexOf(oid);
    const lane = active < 0 ? allocate(oid) : active;
    const rails: Rail[] = [];
    lanes.forEach((tip, index) => {
      if (tip && index !== lane) rails.push({ from: index, to: index, color: index });
    });
    lanes[lane] = null;
    const edges = parents.map((parent, index) => {
      let target = lanes.indexOf(parent);
      if (target < 0 && index === 0) {
        target = lane;
        lanes[lane] = parent;
      } else if (target < 0) target = allocate(parent);
      return { from: lane, to: target, color: index === 0 ? lane : target };
    });
    const width = lanes.length;
    while (lanes.length && lanes.at(-1) === null) lanes.pop();
    return { lane, incoming: active >= 0, rails, edges, width };
  });
}
