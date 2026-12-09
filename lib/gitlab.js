class GitLab {
  constructor(gitlabCfg, getHeaders) {
    this.cfg = gitlabCfg; // live config: the GitLab URL can change on the Setup screen
    this.getHeaders = getHeaders;
  }

  get base() {
    return this.cfg.url + '/api/v4';
  }

  async req(p, { all = false, params = {}, method = 'GET', body } = {}) {
    const url = new URL(this.base + p);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (all && !url.searchParams.has('per_page')) url.searchParams.set('per_page', '100');
    const out = [];
    for (let guard = 0; guard < 50; guard++) {
      const headers = await this.getHeaders();
      if (body) headers['Content-Type'] = 'application/json';
      const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
      if (!r.ok) {
        const err = new Error(`GitLab ${r.status} on ${p}: ${(await r.text()).slice(0, 200)}`);
        err.status = r.status;
        throw err;
      }
      const data = await r.json();
      if (!all) return data;
      out.push(...data);
      const next = r.headers.get('x-next-page');
      if (!next) break;
      url.searchParams.set('page', next);
    }
    return out;
  }

  me() {
    return this.req('/user');
  }

  reviewRequests(username) {
    return this.req('/merge_requests', {
      all: true,
      params: { scope: 'all', state: 'opened', reviewer_username: username },
    });
  }

  mr(pid, iid) {
    return this.req(`/projects/${pid}/merge_requests/${iid}`);
  }

  approvals(pid, iid) {
    return this.req(`/projects/${pid}/merge_requests/${iid}/approvals`);
  }

  async diffs(pid, iid) {
    try {
      return await this.req(`/projects/${pid}/merge_requests/${iid}/diffs`, { all: true });
    } catch (e) {
      if (e.status !== 404) throw e;
      const c = await this.req(`/projects/${pid}/merge_requests/${iid}/changes`);
      return c.changes || [];
    }
  }

  createDiscussion(pid, iid, body, position) {
    return this.req(`/projects/${pid}/merge_requests/${iid}/discussions`, { method: 'POST', body: position ? { body, position } : { body } });
  }

  reply(pid, iid, discussionId, body) {
    return this.req(`/projects/${pid}/merge_requests/${iid}/discussions/${discussionId}/notes`, { method: 'POST', body: { body } });
  }

  async reqText(p, params = {}) {
    const url = new URL(this.base + p);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const r = await fetch(url, { headers: await this.getHeaders() });
    if (!r.ok) {
      const err = new Error(`GitLab ${r.status} on ${p}`);
      err.status = r.status;
      throw err;
    }
    return r.text();
  }

  // What changed between two commits (direct diff from..to) and the commits in between
  compare(pid, from, to) {
    return this.req(`/projects/${pid}/repository/compare`, { params: { from, to, straight: 'true' } });
  }

  rawFile(pid, filePath, ref) {
    return this.reqText(`/projects/${pid}/repository/files/${encodeURIComponent(filePath)}/raw`, { ref });
  }

  discussions(pid, iid) {
    return this.req(`/projects/${pid}/merge_requests/${iid}/discussions`, { all: true });
  }
}

module.exports = GitLab;
