// Normalization helpers for Codex webSearch items (Codex often populates query
// and action fields only on item/completed).

export function webInput(item, started) {
  const action = item.action ?? started?.action ?? {};
  const earlier = action.type === started?.action?.type ? started?.action : null;
  const batch = action.queries ?? earlier?.queries;
  const queries = Array.isArray(batch) ? batch.filter((q) => typeof q === 'string' && q.trim()) : [];
  const url = action.url || earlier?.url;
  const pattern = action.pattern || earlier?.pattern;
  const query = action.query || queries[0] || item.query || earlier?.query || started?.query || url || '';
  const input = { query };
  if (action.type) input.action = action.type;
  if (queries.length) input.queries = queries;
  if (url) input.url = url;
  if (pattern) input.pattern = pattern;
  return input;
}

export function webResult(item) {
  if (!Array.isArray(item.results)) return { text: 'Codex did not return web results.', bad: false };
  if (!item.results.length) return { text: 'Codex returned an empty web result list.', bad: false };
  const sources = new Map();
  const errors = [];
  let unknown = 0;
  for (const r of item.results) {
    if (r?.type === 'error' || r?.error || (r?.type === 'text_result' && r.title === 'Internal Error' && !r.url)) {
      const reason = r.error?.message || r.message || (typeof r.error === 'string' && r.error) || r.title;
      errors.push(typeof reason === 'string' ? reason.slice(0, 250) : 'Codex search error');
      continue;
    }
    const url = typeof r?.url === 'string' ? URL.parse(r.url) : null;
    if (r?.type === 'text_result' && url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
      if (!sources.has(r.url)) sources.set(r.url, typeof r.title === 'string' ? r.title.slice(0, 160) : '');
    } else {
      unknown++;
    }
  }
  const summary = [`Codex returned ${sources.size} URL${sources.size === 1 ? '' : 's'}`];
  if (errors.length) summary.push(`${errors.length} error${errors.length === 1 ? '' : 's'} (${errors[0]})`);
  if (unknown) summary.push(`${unknown} unattributed result${unknown === 1 ? '' : 's'}`);
  const lines = [summary.join(', ') + '.'];
  for (const [url, title] of sources) lines.push(title ? `${url} — ${title}` : url);
  return { text: lines.join('\n'), bad: errors.length === item.results.length };
}
