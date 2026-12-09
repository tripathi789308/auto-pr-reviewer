const fs = require('fs');
const path = require('path');

function remotePath(url) {
  // git@gitlab.com:group/sub/repo.git | https://gitlab.com/group/sub/repo.git -> group/sub/repo
  const m = String(url).match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^:/]+(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i);
  return m ? m[1].toLowerCase() : null;
}

function originUrl(dir) {
  try {
    let gitDir = path.join(dir, '.git');
    const st = fs.statSync(gitDir);
    if (st.isFile()) {
      const m = fs.readFileSync(gitDir, 'utf8').match(/gitdir:\s*(.+)/);
      if (!m) return null;
      gitDir = path.resolve(dir, m[1].trim());
    }
    const cfg = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
    const m = cfg.match(/\[remote "origin"\][^[]*?url\s*=\s*(\S+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** Map of gitlab project path (lowercase) -> absolute local clone dir.
 *  Scans root up to 3 levels deep, and also looks INSIDE repos, so clones nested in another
 *  repo (e.g. hub-setup-initializer/hub_repos/hub-api) are found too. The shallowest clone wins. */
const SKIP = new Set(['node_modules', 'vendor', 'dist', 'build', 'target', 'venv', '__pycache__']);
function scanRepos(root, maxDepth = 3) {
  const map = {};
  let queue = [[root, 0]];
  while (queue.length) {
    const next = [];
    for (const [dir, depth] of queue) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (fs.existsSync(path.join(full, '.git'))) {
          const p = remotePath(originUrl(full) || '');
          if (p && !map[p]) map[p] = full;
        }
        if (depth + 1 < maxDepth) next.push([full, depth + 1]);
      }
    }
    queue = next; // breadth-first, so a top-level clone beats a nested copy of the same repo
  }
  return map;
}

module.exports = { scanRepos, remotePath };
