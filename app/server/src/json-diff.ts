// A plain structural comparison of two saved versions: the paths that differ, with short before and after values.
const short = (v: unknown) => { const s = JSON.stringify(v); return s === undefined ? 'missing' : s.length > 160 ? s.slice(0, 157) + '…' : s; };
export function diffJson(a: unknown, b: unknown, limit = 200): { changes: { path: string; before: string; after: string }[]; truncated: boolean; same: boolean } {
  const changes: { path: string; before: string; after: string }[] = [];
  const walk = (x: unknown, y: unknown, path: string) => {
    if (changes.length > limit) return;
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    const objs = x && y && typeof x === 'object' && typeof y === 'object' && Array.isArray(x) === Array.isArray(y);
    if (!objs) { changes.push({ path: path || '(whole)', before: short(x), after: short(y) }); return; }
    const keys = new Set([...Object.keys(x as object), ...Object.keys(y as object)]);
    for (const k of keys) walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], path ? (Array.isArray(x) ? `${path}[${k}]` : `${path}.${k}`) : Array.isArray(x) ? `[${k}]` : k);
  };
  walk(a, b, '');
  return { changes: changes.slice(0, limit), truncated: changes.length > limit, same: changes.length === 0 };
}
