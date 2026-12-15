/**
 * Minimal, dependency-free HTML form scraping for IcingaWeb2 command forms.
 * Only what we need: find a form, read its action and its named inputs.
 */

export interface HtmlForm {
  action?: string;
  name?: string;
  /** All named <input>, <button> and <select>/<textarea> defaults, in order. */
  fields: Array<[string, string]>;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[e.toLowerCase()] ?? whole;
  });
}

export function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  // Skip the tag name.
  const body = tag.replace(/^<\s*[a-z0-9-]+/i, '').replace(/\/?>$/, '');
  for (let m = re.exec(body); m; m = re.exec(body)) {
    attrs[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

export function parseForms(html: string): HtmlForm[] {
  const forms: HtmlForm[] = [];
  const formRe = /<form\b[^>]*>[\s\S]*?<\/form>/gi;
  for (let m = formRe.exec(html); m; m = formRe.exec(html)) {
    const block = m[0];
    const open = /^<form\b[^>]*>/i.exec(block)![0];
    const a = parseAttributes(open);
    const fields: Array<[string, string]> = [];
    const fieldRe = /<(input|button)\b[^>]*>/gi;
    for (let f = fieldRe.exec(block); f; f = fieldRe.exec(block)) {
      const fa = parseAttributes(f[0]);
      if (!fa.name) continue;
      const type = (fa.type ?? '').toLowerCase();
      if ((type === 'checkbox' || type === 'radio') && !('checked' in fa)) continue;
      fields.push([fa.name, fa.value ?? '']);
    }
    forms.push({ action: a.action, name: a.name, fields });
  }
  return forms;
}

/** First form whose action contains `actionPart` (or whose name matches). */
export function findForm(html: string, match: { action?: string; name?: string }): HtmlForm | undefined {
  return parseForms(html).find(
    (f) => (match.action && f.action?.includes(match.action)) || (match.name && f.name === match.name),
  );
}

/** Validation errors rendered by Icinga Web's form framework. */
export function formErrors(html: string): string[] {
  const out: string[] = [];
  const re = /<ul[^>]*class=["'][^"']*\berrors\b[^"']*["'][^>]*>([\s\S]*?)<\/ul>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    for (const li of m[1]!.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)) {
      const text = decodeEntities(li[1]!.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      if (text) out.push(text);
    }
  }
  return out;
}
