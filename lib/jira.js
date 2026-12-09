function adfToText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';
  const inner = (node.content || []).map(adfToText).join('');
  if (['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote', 'tableRow'].includes(node.type)) return inner + '\n';
  return inner;
}

class Jira {
  // getTarget() -> { base, browse, headers } | null  (PAT/basic auth or OAuth via api.atlassian.com)
  constructor(jiraCfg, getTarget) {
    const { url } = jiraCfg;
    this.fallbackUrl = url;
    this.getTarget = getTarget;
    this.cfg = jiraCfg; // live config: project keys can change on the Setup screen
    this.lastBrowse = url || null;
  }

  browseUrl(key) {
    return this.lastBrowse ? `${this.lastBrowse}/browse/${key}` : null;
  }

  extractKeys(...texts) {
    const keys = [];
    const pk = this.cfg.projectKeys || [];
    const re = pk.length
      ? new RegExp(`\\b(${pk.map((k) => k.replace(/[^A-Za-z0-9]/g, '')).join('|')})-(\\d+)\\b`, 'gi')
      : /\b([A-Z][A-Z0-9]{1,9})-(\d+)\b/g;
    for (const t of texts) {
      for (const m of String(t || '').matchAll(re)) {
        const k = `${m[1].toUpperCase()}-${m[2]}`;
        if (!keys.includes(k)) keys.push(k);
      }
    }
    return keys;
  }

  async issue(key) {
    const t = await this.getTarget();
    if (!t) return { key, url: this.browseUrl(key), unavailable: 'Jira not connected' };
    this.lastBrowse = t.browse;
    const fields = 'summary,description,status,issuetype,priority,assignee,reporter,parent,labels,updated';
    const r = await fetch(`${t.base}/rest/api/3/issue/${encodeURIComponent(key)}?fields=${fields}&expand=renderedFields`, {
      headers: { ...t.headers, Accept: 'application/json' },
    });
    if (!r.ok) return { key, url: this.browseUrl(key), unavailable: `Jira ${r.status}` };
    const j = await r.json();
    const f = j.fields || {};
    return {
      key,
      url: this.browseUrl(key),
      summary: f.summary,
      status: f.status?.name,
      statusCategory: f.status?.statusCategory?.key,
      type: f.issuetype?.name,
      typeIcon: f.issuetype?.iconUrl,
      priority: f.priority?.name,
      priorityIcon: f.priority?.iconUrl,
      assignee: f.assignee ? { name: f.assignee.displayName, avatar: f.assignee.avatarUrls?.['48x48'] } : null,
      reporter: f.reporter ? { name: f.reporter.displayName, avatar: f.reporter.avatarUrls?.['48x48'] } : null,
      parent: f.parent ? { key: f.parent.key, summary: f.parent.fields?.summary } : null,
      labels: f.labels || [],
      descriptionHtml: j.renderedFields?.description || '',
      descriptionText: adfToText(f.description).trim(),
      fetchedAt: Date.now(),
    };
  }
}

module.exports = Jira;
