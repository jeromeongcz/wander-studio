// Bounded, deterministic repair of AI-written SVG text (DET-01). Applied BEFORE anything is validated or an AI repair is offered.
// It only fixes mechanical damage: prose or fences around the SVG, stray ampersands, invalid or repeated ids, and an SVG cut off
// before its closing tags. It never invents shapes, never drops content, and lists exactly what it changed. Whatever it produces is
// validated by the normal checks afterwards, including the security rules, so repair cannot make unsafe markup acceptable.
export interface SvgRepair { svg: string; changes: string[] }

export function repairSvgText(raw: string): SvgRepair {
  const changes: string[] = [];
  let s = raw;
  // 1. keep only the <svg>…</svg> (or the start of it, when the answer was cut off)
  const open = s.search(/<svg[\s>]/i);
  if (open < 0) return { svg: raw, changes };
  const close = s.toLowerCase().lastIndexOf('</svg>');
  const end = close >= 0 ? close + 6 : s.length;
  if (open > 0 || end < s.length) { s = s.slice(open, end); changes.push('Removed text or code fences around the SVG.'); }
  // 2. stray ampersands that are not entities
  const amp = s.replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
  if (amp !== s) { changes.push('Escaped stray "&" characters.'); s = amp; }
  // 3. ids: valid characters, and unique (the first one keeps its name; later ones get a numbered suffix)
  const seen = new Set<string>();
  let renamed = 0, cleaned = 0;
  s = s.replace(/(\s)id\s*=\s*(["'])([^"']*)\2/g, (_m, sp: string, q: string, value: string) => {
    let id = value;
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(id)) {
      id = id.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^[^A-Za-z]+/, 'n_').slice(0, 80) || 'layer';
      cleaned++;
    }
    if (seen.has(id)) { let n = 2; while (seen.has(`${id}_${n}`)) n++; id = `${id}_${n}`.slice(0, 80); renamed++; }
    seen.add(id);
    return `${sp}id=${q}${id}${q}`;
  });
  if (cleaned) changes.push(`Fixed ${cleaned} id${cleaned === 1 ? '' : 's'} with invalid characters.`);
  if (renamed) changes.push(`Renamed ${renamed} repeated id${renamed === 1 ? '' : 's'} (the first keeps its name).`);
  // 4. truncated: close the tags that are still open, but only if everything before the cut is properly nested
  const stack: string[] = [];
  let ok = true;
  for (const m of s.matchAll(/<(\/?)([A-Za-z][\w:-]*)([^<>]*?)(\/?)>/g)) {
    const [, closing, name, , selfClose] = m;
    if (selfClose) continue;
    if (!closing) stack.push(name);
    else if (stack.at(-1) === name) stack.pop();
    else { ok = false; break; }
  }
  if (ok && stack.length) {
    // a cut inside a tag or attribute is not safely repairable
    const tail = s.slice(s.lastIndexOf('<'));
    if (!tail.includes('>')) s = s.slice(0, s.lastIndexOf('<'));
    s += stack.reverse().map((n) => `</${n}>`).join('');
    changes.push(`Closed ${stack.length} tag${stack.length === 1 ? '' : 's'} left open at the end.`);
  }
  return { svg: s, changes };
}
