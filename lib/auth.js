// "Connect" (OAuth / SSO in the browser) for GitLab and Atlassian (Jira).
// Tokens are stored locally in data/auth.json and refreshed automatically.
// A personal access token in .env still works and takes precedence (useful for CI / headless).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

class Auth {
  constructor(cfg) {
    this.cfg = cfg;
    this.file = path.join(path.dirname(cfg.dataFile), 'auth.json');
    this.data = {};
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {}
    this.pending = new Map(); // state -> { provider, verifier, at }
    this.refreshing = {};
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 1), { mode: 0o600 });
  }

  redirectUri(provider) {
    return `${this.cfg.publicUrl}/auth/${provider}/callback`;
  }

  // ------------------------------------------------------------ status

  status() {
    const g = this.cfg.gitlab;
    const j = this.cfg.jira;
    const at = this.cfg.atlassian;
    return {
      gitlab: {
        connected: Boolean(g.token || this.data.gitlab?.refresh_token || this.data.gitlab?.access_token),
        via: g.token ? 'token' : this.data.gitlab ? 'sso' : null,
        canConnect: Boolean(g.oauthClientId),
        user: this.data.gitlab?.user || null,
        url: g.url,
      },
      jira: {
        connected: Boolean((j.url && j.email && j.token) || this.data.atlassian?.refresh_token),
        via: j.url && j.email && j.token ? 'token' : this.data.atlassian ? 'sso' : null,
        canConnect: Boolean(at.clientId && at.clientSecret),
        site: this.data.atlassian?.site || (j.url ? { url: j.url, name: j.url.replace(/^https?:\/\//, '') } : null),
        user: this.data.atlassian?.user || null,
      },
      redirectUris: { gitlab: this.redirectUri('gitlab'), atlassian: this.redirectUri('atlassian') },
    };
  }

  // ------------------------------------------------------------ start

  startUrl(provider) {
    const state = b64url(crypto.randomBytes(18));
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    for (const [k, v] of this.pending) if (Date.now() - v.at > 15 * 60_000) this.pending.delete(k);
    this.pending.set(state, { provider, verifier, at: Date.now() });

    if (provider === 'gitlab') {
      const u = new URL(this.cfg.gitlab.url + '/oauth/authorize');
      u.search = new URLSearchParams({
        client_id: this.cfg.gitlab.oauthClientId,
        redirect_uri: this.redirectUri('gitlab'),
        response_type: 'code',
        scope: 'api read_user', // 'api' is needed to post review comments
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      return u.toString();
    }
    if (provider === 'atlassian') {
      const u = new URL(this.cfg.atlassian.authUrl + '/authorize');
      u.search = new URLSearchParams({
        audience: 'api.atlassian.com',
        client_id: this.cfg.atlassian.clientId,
        scope: 'read:jira-work read:jira-user offline_access',
        redirect_uri: this.redirectUri('atlassian'),
        state,
        response_type: 'code',
        prompt: 'consent',
      });
      return u.toString();
    }
    throw new Error('Unknown provider');
  }

  // ------------------------------------------------------------ callback

  async callback(provider, params) {
    if (params.get('error')) throw new Error(params.get('error_description') || params.get('error'));
    const p = this.pending.get(params.get('state'));
    if (!p || p.provider !== provider) throw new Error('This sign-in link expired. Please press Connect again.');
    this.pending.delete(params.get('state'));
    const code = params.get('code');

    if (provider === 'gitlab') {
      const tok = await this.gitlabToken({ grant_type: 'authorization_code', code, redirect_uri: this.redirectUri('gitlab'), code_verifier: p.verifier });
      const me = await fetch(this.cfg.gitlab.url + '/api/v4/user', { headers: { Authorization: `Bearer ${tok.access_token}` } }).then((r) => r.json());
      this.data.gitlab = { ...this.norm(tok), user: { id: me.id, username: me.username, name: me.name, avatar: me.avatar_url } };
    } else {
      const tok = await this.atlassianToken({ grant_type: 'authorization_code', code, redirect_uri: this.redirectUri('atlassian') });
      const sites = await fetch(this.cfg.atlassian.apiUrl + '/oauth/token/accessible-resources', {
        headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/json' },
      }).then((r) => r.json());
      const jiraSites = (Array.isArray(sites) ? sites : []).filter((s) => (s.scopes || []).some((x) => x.includes('jira')));
      const prefer = this.cfg.jira.url && jiraSites.find((s) => s.url.replace(/\/+$/, '') === this.cfg.jira.url);
      const site = prefer || jiraSites[0];
      if (!site) throw new Error('Your Atlassian account has no Jira site this app can access.');
      let user = null;
      try {
        const me = await fetch(`${this.cfg.atlassian.apiUrl}/ex/jira/${site.id}/rest/api/3/myself`, {
          headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/json' },
        }).then((r) => r.json());
        user = { name: me.displayName, avatar: me.avatarUrls?.['48x48'] };
      } catch {}
      this.data.atlassian = { ...this.norm(tok), site: { id: site.id, url: site.url.replace(/\/+$/, ''), name: site.name }, user };
    }
    this.save();
  }

  disconnect(provider) {
    delete this.data[provider === 'jira' ? 'atlassian' : provider];
    this.save();
  }

  // ------------------------------------------------------------ tokens

  norm(tok) {
    return {
      access_token: tok.access_token,
      refresh_token: tok.refresh_token,
      expires_at: Date.now() + (Number(tok.expires_in) || 3600) * 1000,
    };
  }

  async post(url, body, json) {
    const r = await fetch(url, {
      method: 'POST',
      headers: json ? { 'Content-Type': 'application/json' } : { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: json ? JSON.stringify(body) : new URLSearchParams(body),
    });
    const t = await r.json().catch(() => ({}));
    if (!r.ok || !t.access_token) throw new Error(`Sign-in failed (${r.status}): ${t.error_description || t.error || 'no token returned'}`);
    return t;
  }

  gitlabToken(body) {
    const extra = { client_id: this.cfg.gitlab.oauthClientId };
    if (this.cfg.gitlab.oauthClientSecret) extra.client_secret = this.cfg.gitlab.oauthClientSecret;
    return this.post(this.cfg.gitlab.url + '/oauth/token', { ...body, ...extra });
  }

  atlassianToken(body) {
    return this.post(this.cfg.atlassian.authUrl + '/oauth/token', { ...body, client_id: this.cfg.atlassian.clientId, client_secret: this.cfg.atlassian.clientSecret }, true);
  }

  async access(provider) {
    const d = this.data[provider];
    if (!d) return null;
    if (d.expires_at - Date.now() > 60_000) return d.access_token;
    if (!d.refresh_token) return d.access_token;
    if (!this.refreshing[provider]) {
      this.refreshing[provider] = (async () => {
        try {
          const tok =
            provider === 'gitlab'
              ? await this.gitlabToken({ grant_type: 'refresh_token', refresh_token: d.refresh_token, redirect_uri: this.redirectUri('gitlab') })
              : await this.atlassianToken({ grant_type: 'refresh_token', refresh_token: d.refresh_token });
          Object.assign(d, this.norm(tok), { refresh_token: tok.refresh_token || d.refresh_token });
          this.save();
        } catch (e) {
          // refresh token revoked/expired → force a new Connect
          delete this.data[provider];
          this.save();
          throw new Error(`${provider === 'gitlab' ? 'GitLab' : 'Jira'} session expired — please Connect again.`);
        } finally {
          this.refreshing[provider] = null;
        }
      })();
    }
    await this.refreshing[provider];
    return this.data[provider]?.access_token || null;
  }

  // Auth headers for the API clients
  async gitlabHeaders() {
    if (this.cfg.gitlab.token) return { 'PRIVATE-TOKEN': this.cfg.gitlab.token };
    const t = await this.access('gitlab');
    if (!t) throw Object.assign(new Error('GitLab is not connected'), { notConnected: true });
    return { Authorization: `Bearer ${t}` };
  }

  /** { base, browse, headers } or null when Jira isn't connected */
  async jiraTarget() {
    const j = this.cfg.jira;
    if (j.url && j.email && j.token) {
      return { base: j.url, browse: j.url, headers: { Authorization: 'Basic ' + Buffer.from(`${j.email}:${j.token}`).toString('base64') } };
    }
    const a = this.data.atlassian;
    if (!a) return null;
    const t = await this.access('atlassian');
    if (!t) return null;
    return { base: `${this.cfg.atlassian.apiUrl}/ex/jira/${a.site.id}`, browse: a.site.url, headers: { Authorization: `Bearer ${t}` } };
  }
}

module.exports = Auth;
