import {spawn, ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {readFile, lstat, readlink, realpath} from 'node:fs/promises';
import path from 'node:path';
import {Readable} from 'node:stream';

const MAX_BYTES = 64 * 1024 * 1024;
const TEXT_LIMIT = 16 * 1024;
const BODY_LIMIT = 8 * 1024;
const READ_TIMEOUT = 15000;
const BLAME_TIMEOUT = 30000;
const WRITE_TIMEOUT = 60000;
const NETWORK_TIMEOUT = 120000;
const UNTRACKED_LIMIT = 256 * 1024;
const STATUS_LIMIT = 5000;
const PAGE = 50;
const LOG_FORMAT = '%H%x00%P%x00%an%x00%aI%x00%s%x00%D';
const isOid = value => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
function remember(map, key, value, limit = 32) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
  return value;
}

function fail(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

function safeRev(value) {
  if (typeof value !== 'string' || !value || value.length > 200 || value.startsWith('-') ||
    value.includes('..') || /[\s~^:?*[\\\x00-\x1f]/.test(value)) throw fail('引用无效');
  return value;
}

function safeName(value) {
  if (typeof value !== 'string' || !value || value.length > 200 || value.startsWith('-') ||
    value.includes('..') || value.endsWith('/') || value.endsWith('.lock') || value === '@' ||
    !/^[A-Za-z0-9._\/-]+$/.test(value)) throw fail('名称无效');
  return value;
}

function safePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0')) throw fail('路径无效');
  const normalized = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) throw fail('路径无效');
  return value;
}

function safePaths(value) {
  if (!Array.isArray(value) || !value.length || value.length > 500) throw fail('文件列表无效');
  return value.map(safePath);
}

function toEpoch(value, endOfDay) {
  const text = typeof value === 'string' ? value : '';
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? text + (endOfDay ? 'T23:59:59.999' : 'T00:00:00') : text);
  if (Number.isNaN(date.getTime())) throw fail('日期格式无效');
  return Math.floor(date.getTime() / 1000);
}

function toCount(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.treeKilled) return;
  child.treeKilled = true;
  if (process.platform === 'win32') {
    // Windows 上 child.kill() 只结束 git 本身，git remote-http 等子进程会变成孤儿继续占用连接
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
    killer.on('error', () => ChildProcess.prototype.kill.call(child));
    killer.unref();
    return;
  }
  // Git and its hooks share a dedicated process group on POSIX. Calling the
  // overridden child.kill() here would recurse and never terminate anything.
  try { process.kill(-child.pid, 'SIGTERM'); }
  catch (error) { if (error.code !== 'ESRCH') ChildProcess.prototype.kill.call(child); }
  const force = setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }, 1000);
  force.unref();
  child.once('close', () => clearTimeout(force));
}

function run(directory, args, input = '', options = {}) {
  const env = {...process.env, GIT_TERMINAL_PROMPT: '0'};
  if (!options.write) env.GIT_OPTIONAL_LOCKS = '0';
  const base = ['--no-pager', '--literal-pathspecs', '-c', 'core.quotePath=false', '-C', directory];
  if (!options.write) base.push('--no-lazy-fetch');
  const git = spawn('git', [...base, ...args], {
    windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], env
  });
  git.kill = () => killTree(git);
  git.stdin.on('error', () => {});
  git.stdin.end(input);
  return git;
}

async function collect(directory, args, input, options = {}) {
  if (options.signal?.aborted) throw fail('操作已取消', {name: 'AbortError'});
  const started = Date.now(), child = run(directory, args, input, options);
  const out = [], err = [], limit = options.write ? TEXT_LIMIT : MAX_BYTES;
  let outBytes = 0, errBytes = 0, timedOut = false, overflow = false;
  const stop = () => killTree(child);
  const timer = setTimeout(() => { timedOut = true; stop(); },
    options.timeoutMs ?? (options.write ? WRITE_TIMEOUT : READ_TIMEOUT));
  options.signal?.addEventListener('abort', stop, {once: true});
  child.on('error', issue => err.push(Buffer.from(issue.message)));
  child.stdout.on('data', chunk => {
    if (outBytes < limit) out.push(chunk.subarray(0, limit - outBytes));
    outBytes += chunk.length;
    if (!options.write && outBytes > limit) { overflow = true; stop(); }
  });
  child.stderr.on('data', chunk => {
    if (errBytes < TEXT_LIMIT) err.push(chunk.subarray(0, TEXT_LIMIT - errBytes));
    errBytes += chunk.length;
  });
  // close follows spawn errors too, so missing Git cannot leak the timer.
  const code = await new Promise(resolve => child.once('close', resolve));
  clearTimeout(timer);
  options.signal?.removeEventListener('abort', stop);
  const suffix = '\n…（输出过长，已截断）';
  return {code, timedOut, overflow, durationMs: Date.now() - started,
    stdout: Buffer.concat(out).toString('utf8') + (outBytes > limit ? suffix : ''),
    stderr: Buffer.concat(err).toString('utf8') + (errBytes > TEXT_LIMIT ? suffix : '')};
}

async function read(directory, args, input, options) {
  const result = await collect(directory, args, input, options);
  if (result.timedOut) throw fail('Git 命令超时', result);
  if (result.overflow) throw fail('Git 输出超过限制', result);
  if (result.code !== 0) throw fail(result.stderr.trim() || 'Git 无法读取该对象', result);
  return result.stdout;
}

const execute = (directory, args, input, options = {}) => collect(directory, args, input, {...options, write: true});

function textChild(text) {
  const child = new EventEmitter();
  child.stdout = Readable.from([Buffer.from(text, 'utf8')]);
  child.stderr = Readable.from([]);
  child.exitCode = null;
  child.kill = () => child.stdout.destroy();
  child.stdout.on('end', () => { child.exitCode = 0; child.emit('close', 0); });
  child.stdout.on('error', () => { child.exitCode = 1; child.emit('close', 1); });
  return child;
}

function numstat(part) {
  return part.replace(/^\n/, '').match(/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/);
}

function parseChanges(raw) {
  const parts = raw.split('\0'), items = [], stats = new Map();
  for (let i = 0; i < parts.length;) {
    const part = parts[i++];
    if (part.startsWith(':')) {
      const status = part.slice(part.lastIndexOf(' ') + 1), name = parts[i++];
      items.push(/^[RC]/.test(status)
        ? {status: status[0], before: name, path: parts[i++]}
        : {status, path: name});
    } else {
      const row = numstat(part);
      if (!row) continue;
      const file = row[3] || parts[i + 1];
      if (!row[3]) i += 2;
      stats.set(file, {added: toCount(row[1]), deleted: toCount(row[2])});
    }
  }
  return items.map(item => Object.assign(item, stats.get(item.path)));
}

function parseDecorations(text, refs) {
  if (!text) return [];
  const byName = refs instanceof Map ? refs : new Map(refs.map(ref => [ref.short, ref]));
  return text.split(', ').map(part => part.trim()).filter(Boolean).map(part => {
    if (part === 'HEAD') return {name: 'HEAD', kind: 'head', current: true};
    if (part.startsWith('HEAD -> ')) return {name: part.slice(8), kind: 'head', current: true};
    if (part.startsWith('tag: ')) return {name: part.slice(5), kind: 'tag', current: false};
    const found = byName.get(part);
    return {name: part, kind: found ? found.kind : (part.includes('/') ? 'remote' : 'head'), current: false};
  });
}

function parseLog(raw, refs) {
  const fields = raw.split('\0'), items = [], byName = new Map(refs.map(ref => [ref.short, ref]));
  for (let i = 0; i + 5 < fields.length;) {
    const [id, parentLine, author, date, subject, decorate] = fields.slice(i, i + 6);
    i += 6;
    const item = {id, parents: parentLine.split(' ').filter(Boolean), author, date, subject,
      refs: parseDecorations(decorate, byName)};
    while (i < fields.length && !isOid(fields[i])) {
      const row = numstat(fields[i++]);
      if (!row) continue;
      item.stat ||= {added: 0, deleted: 0};
      item.stat.added += toCount(row[1]);
      item.stat.deleted += toCount(row[2]);
      if (!row[3]) i += 2;
    }
    items.push(item);
  }
  return items;
}

function splitFields(entry, count) {
  const fields = [];
  let rest = entry;
  for (let i = 1; i < count; i++) {
    const index = rest.indexOf(' ');
    fields.push(rest.slice(0, index));
    rest = rest.slice(index + 1);
  }
  fields.push(rest);
  return fields;
}

export async function repository(directory) {
  const root = (await read(directory, ['rev-parse', '--show-toplevel'])).trimEnd();
  const known = new Map(), immutableFiles = new Map(), listings = new Map(), historyPages = new Map();
  const referenceKeys = new WeakMap();
  const diffOptions = ['-r', '-M', '--no-ext-diff', '--no-textconv'];
  let pendingRefs = null;

  async function refs() {
    // Coalesce only in-flight reads. External Git changes are visible on the next
    // call; no timer or permanent snapshot can hide a changed branch.
    if (!pendingRefs) {
      const request = (async () => {
        const fields = '%(HEAD)%00%(refname)%00%(objectname)%00%(symref)%00%(upstream:short)%00';
        const suffix = '%00%(*objectname)%00%(creatordate:short)';
        let sha = '', head = '', rows;
        try {
          rows = await read(root, ['for-each-ref', '--format=' + fields + '%(ahead-behind:HEAD)' + suffix,
            'refs/heads', 'refs/remotes', 'refs/tags']);
        } catch (error) {
          sha = (await read(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '')).trim();
          if (sha) throw error;
          rows = await read(root, ['for-each-ref', '--format=' + fields + suffix,
            'refs/heads', 'refs/remotes', 'refs/tags']);
        }
        const list = [], decorations = new Map();
        for (const row of rows.split('\n').filter(Boolean)) {
          const [current, name, object, symbolic, upstream, aheadBehind, peeled, date] = row.split('\0');
          const objectId = peeled || object, short = name.replace(/^refs\/(heads|remotes|tags)\//, '');
          const kind = name.startsWith('refs/heads/') ? 'head' : name.startsWith('refs/tags/') ? 'tag' : 'remote';
          const labels = decorations.get(objectId) || [];
          const label = {name: short, kind, current: current === '*'};
          if (label.current) labels.unshift(label); else labels.push(label);
          decorations.set(objectId, labels);
          if (symbolic) continue;
          if (current === '*') { head = name; sha = object; }
          const [ahead, behind] = aheadBehind ? aheadBehind.split(' ').map(Number) : [null, null];
          list.push({name, kind, short, sha: objectId,
            upstream: upstream || '', current: current === '*', date: date || '',
            ahead: Number.isFinite(ahead) ? ahead : null, behind: Number.isFinite(behind) ? behind : null});
        }
        if (!head) {
          [sha, head] = await Promise.all([
            read(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).then(value => value.trim()).catch(() => ''),
            read(root, ['symbolic-ref', '-q', 'HEAD']).then(value => value.trim()).catch(() => '')
          ]);
        }
        const tips = [...new Set([...list.filter(ref => ref.kind !== 'tag').map(ref => ref.sha), sha].filter(Boolean))];
        if (sha && !head) decorations.set(sha, [{name: 'HEAD', kind: 'head', current: true}, ...(decorations.get(sha) || [])]);
        return {value: {head, detached: !!sha && !head, sha, refs: list, tips},
          fingerprint: rows + '\0' + sha + '\0' + head, decorations};
      })().finally(() => { if (pendingRefs === request) pendingRefs = null; });
      pendingRefs = request;
    }
    const snapshot = await pendingRefs, value = structuredClone(snapshot.value);
    referenceKeys.set(value, snapshot);
    return value;
  }

  async function refresh() {
    pendingRefs = null;
    known.clear();
    immutableFiles.clear();
    listings.clear();
    historyPages.clear();
    return refs();
  }

  async function resolveCommit(id) {
    const rev = safeRev(id);
    if (isOid(rev) && known.has(rev)) return {id: rev, parents: known.get(rev)};
    const raw = await read(root, ['log', '-1', '--no-show-signature', '--format=%H%x00%P', rev, '--'])
      .catch(() => { throw fail('提交不存在'); });
    const [sha, line = ''] = raw.split('\0');
    if (!isOid(sha)) throw fail('提交不存在');
    const parents = line.trim().split(' ').filter(Boolean);
    remember(known, sha, parents, 1024);
    return {id: sha, parents};
  }

  async function parents(id) { return (await resolveCommit(id)).parents.slice(); }

  async function commits({ref = '', skip = 0, filter = {}} = {}) {
    const info = await refs();
    if (!Number.isSafeInteger(skip) || skip < 0) throw fail('分页位置无效');
    let selected = info.tips;
    if (ref) {
      const found = info.refs.find(item => item.name === ref);
      if (!found) throw fail('分支不存在');
      selected = [found.sha];
    }
    if (!selected.length) return {items: [], more: false};
    const snapshot = referenceKeys.get(info);
    const key = JSON.stringify([snapshot.fingerprint, ref, skip, filter]);
    if (historyPages.has(key)) return structuredClone(historyPages.get(key));
    const args = ['log', '--no-show-signature', '--topo-order', '--max-count=' + (PAGE + 1), '--skip=' + skip,
      '-z', '--numstat', '--full-diff', '--no-ext-diff', '--no-textconv', '--format=' + LOG_FORMAT];
    if (filter.q) args.push('--fixed-strings', '-i', '--grep=' + filter.q);
    if (filter.author) args.push('--author=' + filter.author);
    if (filter.since) args.push('--since=@' + toEpoch(filter.since, false));
    if (filter.until) args.push('--until=@' + toEpoch(filter.until, true));
    args.push('--stdin');
    if (filter.path) args.push('--', safePath(filter.path));
    const items = parseLog(await read(root, args, selected.join('\n') + '\n'), info.refs);
    // Both the graph tips and its labels belong to the same reference snapshot;
    // a concurrent ref move cannot cache labels from B under the key for A.
    for (const item of items) {
      item.refs = snapshot.decorations.get(item.id) || [];
      remember(known, item.id, item.parents, 1024);
    }
    const page = {items: items.slice(0, PAGE), more: items.length > PAGE};
    remember(historyPages, key, page, 16);
    return structuredClone(page);
  }

  async function commit(id) {
    const raw = await read(root, ['log', '-1', '--no-show-signature',
      '--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s%x00%D%x1e%b', safeRev(id), '--'])
      .catch(() => { throw fail('提交不存在'); });
    const [head, body = ''] = raw.split('\x1e');
    const [sha, parentLine, author, email, date, committer, committerEmail, committerDate, subject, decorate] = head.split('\0');
    const parents = parentLine.split(' ').filter(Boolean);
    const info = await refs();
    remember(known, sha, parents.slice(), 1024);
    return {
      id: sha, parents, author, email, date, committer, committerEmail, committerDate,
      subject, body: body.replace(/\s+$/, '').slice(0, BODY_LIMIT), bodyTruncated: body.length > BODY_LIMIT,
      refs: parseDecorations(decorate, info.refs)
    };
  }

  async function resolveTarget(target) {
    if (!target || typeof target !== 'object') throw fail('对比目标无效');
    if (target.kind === 'commit') {
      const resolved = await resolveCommit(target.id);
      const list = resolved.parents;
      const index = Number.isSafeInteger(target.parent) ? target.parent : 0;
      if (index < 0 || index >= Math.max(1, list.length)) throw fail('父提交无效');
      return {args: ['diff-tree', '--root', '--no-commit-id', ...diffOptions],
        revs: list.length ? [list[index], resolved.id] : [resolved.id]};
    }
    if (target.kind === 'range') {
      const a = safeRev(target.a), b = safeRev(target.b);
      const revs = isOid(a) && isOid(b) ? [a, b] : (await read(root,
        ['rev-parse', '--revs-only', '--end-of-options', a + '^{commit}', b + '^{commit}'])).trim().split(/\r?\n/);
      if (revs.length !== 2 || !revs.every(isOid)) throw fail('对比目标无效');
      if (target.three) revs[0] = (await read(root, ['merge-base', ...revs])).trim();
      return {args: ['diff', ...diffOptions], revs};
    }
    if (target.kind === 'stash') {
      const resolved = await resolveCommit(target.ref);
      if (!resolved.parents.length) throw fail('暂存不存在');
      return {args: ['diff', ...diffOptions], revs: [resolved.parents[0], resolved.id]};
    }
    if (target.kind === 'worktree') {
      if (target.stage === 'staged') return {args: ['diff', '--cached', ...diffOptions], revs: []};
      if (target.stage === 'unstaged') return {args: ['diff', ...diffOptions], revs: []};
      if (target.stage === 'untracked') return {untracked: true, path: safePath(target.path)};
      throw fail('工作区阶段无效');
    }
    throw fail('对比目标无效');
  }

  async function files(target) {
    if (!target || typeof target !== 'object') throw fail('对比目标无效');
    const key = JSON.stringify(target);
    const immutable = (target.kind === 'commit' && isOid(target.id)) ||
      (target.kind === 'range' && isOid(target.a) && isOid(target.b)) ||
      (target.kind === 'stash' && isOid(target.ref));
    let snapshot = immutable ? immutableFiles.get(key) : null;
    if (!snapshot) {
      const spec = await resolveTarget(target);
      const paths = target.path ? ['--', safePath(target.path)] : [];
      const items = spec.untracked ? [{status: 'A', path: spec.path, untracked: true}]
        : parseChanges(await read(root, [...spec.args, '--raw', '--numstat', '-z', ...spec.revs, ...paths]));
      snapshot = {spec, items};
      if (immutable && items.length <= 2000) remember(immutableFiles, key, snapshot);
    }
    // patch(index) selects from the last file list shown for this target. Mutable
    // refs have already been resolved to object IDs, so moving them cannot
    // silently change the file selected by an existing index.
    remember(listings, key, snapshot);
    return structuredClone(snapshot.items);
  }

  async function untrackedPatch(file) {
    // Only preview files Git actually reports as untracked. This also excludes
    // .git metadata, ignored files and paths reached through directory links.
    const untracked = await read(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', file]);
    const gitPath = process.platform === 'win32' ? file.replace(/\\/g, '/') : file;
    if (!untracked.split('\0').includes(gitPath)) throw fail('文件不属于未跟踪列表');
    const full = path.join(root, file);
    const info = await lstat(full).catch(() => null);
    if (!info || (!info.isFile() && !info.isSymbolicLink())) throw fail('文件不存在');
    if (info.size > UNTRACKED_LIMIT) return textChild(`--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,1 @@\n+（文件超过 256 KB，未显示内容）\n`);
    let buffer;
    if (info.isSymbolicLink()) {
      // Git tracks the link text, not the contents of its potentially external target.
      buffer = Buffer.from(await readlink(full), 'utf8');
    } else {
      const relative = path.relative(await realpath(root), await realpath(full));
      if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) throw fail('文件不在仓库内');
      buffer = await readFile(full);
    }
    if (buffer.includes(0)) return textChild(`Binary files /dev/null and b/${file} differ\n`);
    const lines = buffer.toString('utf8').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return textChild(`--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map(line => '+' + line).join('\n') + '\n');
  }

  async function patch(target, file) {
    const key = JSON.stringify(target);
    if (!listings.has(key)) await files(target);
    const snapshot = listings.get(key);
    const item = snapshot.items[file];
    if (!Number.isSafeInteger(file) || !item) throw fail('文件不存在');
    if (item.untracked) return untrackedPatch(item.path);
    const spec = snapshot.spec;
    const child = run(root, [...spec.args, '--no-color', '-p', ...spec.revs, '--',
      ...[item.before, item.path].filter(Boolean)]);
    child.on('error', () => {});
    const timer = setTimeout(() => child.kill(), BLAME_TIMEOUT);
    child.on('close', () => clearTimeout(timer));
    return child;
  }

  async function status() {
    const raw = await read(root, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']);
    const parts = raw.split('\0');
    const result = {
      branch: {head: '', upstream: '', ahead: 0, behind: 0, detached: false},
      staged: [], unstaged: [], untracked: [], conflicts: [], truncated: false
    };
    let seen = 0;
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry) continue;
      if (entry.startsWith('# ')) {
        const [key, ...rest] = entry.slice(2).split(' ');
        const value = rest.join(' ');
        if (key === 'branch.head') { result.branch.head = value; result.branch.detached = value === '(detached)'; }
        else if (key === 'branch.oid') result.branch.oid = value;
        else if (key === 'branch.upstream') result.branch.upstream = value;
        else if (key === 'branch.ab') {
          const match = value.match(/^([+-]\d+) ([+-]\d+)$/);
          if (match) { result.branch.ahead = Number(match[1]); result.branch.behind = Number(match[2]); }
        }
        continue;
      }
      if (++seen > STATUS_LIMIT) { result.truncated = true; break; }
      const kind = entry[0];
      if (kind === '?') { result.untracked.push({path: entry.slice(2)}); continue; }
      if (kind === 'u') { result.conflicts.push({path: splitFields(entry, 11)[10]}); continue; }
      const renamed = kind === '2';
      const fields = splitFields(entry, renamed ? 10 : 9);
      const [x, y] = fields[1];
      const file = fields[renamed ? 9 : 8];
      const before = renamed ? parts[++i] : '';
      if (x !== '.') result.staged.push(before ? {status: x, before, path: file} : {status: x, path: file});
      if (y !== '.') result.unstaged.push(before ? {status: y, before, path: file} : {status: y, path: file});
    }
    return result;
  }

  async function stashes() {
    const raw = await read(root, ['stash', 'list', '--format=%gd%x00%H%x00%gs%x00%ci']).catch(() => '');
    return raw.split('\n').filter(Boolean).map(line => {
      const [ref, sha, message, date] = line.split('\0');
      return {ref, sha, message, date};
    });
  }

  async function fileHistory(file, ref = '', skip = 0) {
    const info = await refs();
    if (!Number.isSafeInteger(skip) || skip < 0) throw fail('分页位置无效');
    let rev = info.sha || 'HEAD';
    if (ref) {
      const found = info.refs.find(item => item.name === ref);
      if (!found) throw fail('分支不存在');
      rev = found.sha;
    }
    const raw = await read(root, ['log', '--no-show-signature', '--follow', '-M', '--max-count=' + (PAGE + 1),
      '--skip=' + skip, '-z', '--format=' + LOG_FORMAT, rev, '--', safePath(file)]);
    const items = parseLog(raw, info.refs);
    for (const item of items) remember(known, item.id, item.parents.slice(), 1024);
    return {items: items.slice(0, PAGE), more: items.length > PAGE};
  }

  async function blame(file, rev = '', start = 1, count = 200) {
    const first = Number.isSafeInteger(start) && start > 0 ? start : 1;
    const size = Number.isSafeInteger(count) ? Math.min(Math.max(1, count), 400) : 200;
    const revision = rev ? safeRev(rev) : 'HEAD';
    const raw = await read(root, ['blame', '--line-porcelain', '-L', first + ',' + (first + size), revision, '--', safePath(file)],
      '', {timeoutMs: BLAME_TIMEOUT});
    const lines = [];
    let current = null;
    const flush = () => { if (current && current.text !== null) lines.push(current); };
    for (const line of raw.split('\n')) {
      if (current === null || /^(?:[0-9a-f]{40}|[0-9a-f]{64}) \d+ \d+( \d+)?$/.test(line)) {
        flush();
        const [sha, , number] = line.split(' ');
        current = {sha, number: Number(number), author: '', date: '', summary: '', text: null};
        continue;
      }
      if (line.startsWith('\t')) { current.text = line.slice(1); continue; }
      if (line.startsWith('author ')) current.author = line.slice(7);
      else if (line.startsWith('author-time ')) current.date = new Date(Number(line.slice(12)) * 1000).toISOString();
      else if (line.startsWith('summary ')) current.summary = line.slice(8);
    }
    flush();
    return {lines: lines.slice(0, size), start: first, more: lines.length > size};
  }

  async function stats(ref = '') {
    const scope = ref ? [safeRev(ref)] : ['--all'];
    const [people, dates] = await Promise.all([
      read(root, ['shortlog', '-sn', '--no-merges', '--format=%an', ...scope]).catch(() => ''),
      read(root, ['log', '--format=%ad', '--date=short', '--since=90.days', '--max-count=20000', ...scope]).catch(() => '')
    ]);
    const contributors = people.split('\n').filter(Boolean).slice(0, 200).map(line => {
      const match = line.match(/^\s*(\d+)\t(.*)$/);
      return match ? {name: match[2], count: Number(match[1])} : null;
    }).filter(Boolean);
    const days = new Map(), months = new Map();
    let total = 0;
    for (const date of dates.split('\n').filter(Boolean)) {
      total++;
      days.set(date, (days.get(date) || 0) + 1);
      const month = date.slice(0, 7);
      months.set(month, (months.get(month) || 0) + 1);
    }
    const toList = map => [...map].map(([date, count]) => ({date, count})).sort((a, b) => a.date < b.date ? -1 : 1);
    return {contributors, days: toList(days), months: toList(months), total};
  }

  async function mergeBase(a, b) {
    return (await read(root, ['merge-base', safeRev(a), safeRev(b)])).trim();
  }

  async function conflictFiles() {
    const raw = await read(root, ['status', '--porcelain=v2', '-z', '--untracked-files=no']).catch(() => '');
    return raw.split('\0').filter(entry => entry.startsWith('u ')).map(entry => splitFields(entry, 11)[10]);
  }

  const actions = {
    checkout: {
      risk: 'normal', refresh: ['refs', 'status', 'commits'],
      build: async params => {
        const info = await refs();
        const found = info.refs.find(item => item.name === params.ref);
        if (!found) throw fail('分支不存在');
        if (found.kind === 'head') return {argv: ['checkout', found.short]};
        if (found.kind === 'tag') return {argv: ['checkout', found.name]};
        const local = found.short.split('/').slice(1).join('/');
        if (info.refs.some(item => item.kind === 'head' && item.short === local)) return {argv: ['checkout', local]};
        return {argv: ['checkout', '-b', safeName(local), found.name]};
      }
    },
    'create-branch': {
      risk: 'normal', refresh: ['refs', 'commits'],
      build: params => ({argv: params.checkout
        ? ['checkout', '-b', safeName(params.name), safeRev(params.from || 'HEAD')]
        : ['branch', safeName(params.name), safeRev(params.from || 'HEAD')]})
    },
    'delete-branch': {
      risk: 'destructive', refresh: ['refs', 'commits'],
      build: params => ({argv: ['branch', params.force ? '-D' : '-d', safeName(params.name)]})
    },
    'create-tag': {
      risk: 'normal', refresh: ['refs', 'commits'],
      build: params => ({argv: params.message
        ? ['tag', '-a', safeName(params.name), '-m', String(params.message), safeRev(params.ref || 'HEAD')]
        : ['tag', safeName(params.name), safeRev(params.ref || 'HEAD')]})
    },
    'delete-tag': {
      risk: 'destructive', refresh: ['refs', 'commits'],
      build: params => ({argv: ['tag', '-d', safeName(params.name)]})
    },
    merge: {
      risk: 'normal', refresh: ['refs', 'status', 'commits'],
      build: params => ({argv: ['merge', '--no-edit', ...(params.noFastForward ? ['--no-ff'] : []), safeRev(params.ref)]})
    },
    'cherry-pick': {
      risk: 'normal', refresh: ['refs', 'status', 'commits'],
      build: params => ({argv: ['cherry-pick', safeRev(params.id)]})
    },
    revert: {
      risk: 'normal', refresh: ['refs', 'status', 'commits'],
      build: params => ({argv: ['revert', '--no-edit', safeRev(params.id)]})
    },
    reset: {
      risk: 'destructive', refresh: ['refs', 'status', 'commits'],
      build: params => {
        if (!['soft', 'mixed', 'hard'].includes(params.mode)) throw fail('重置方式无效');
        return {argv: ['reset', '--' + params.mode, safeRev(params.ref || 'HEAD')]};
      }
    },
    stage: {
      risk: 'normal', refresh: ['status'],
      build: params => ({argv: ['add', '--', ...safePaths(params.paths)]})
    },
    'stage-all': {
      risk: 'normal', refresh: ['status'],
      build: () => ({argv: ['add', '-A']})
    },
    unstage: {
      risk: 'normal', refresh: ['status'],
      build: async params => {
        const paths = safePaths(params.paths);
        const head = await read(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '');
        // An unborn branch has no HEAD to restore from. Remove only the index
        // entries, preserving all working-tree files and their current contents.
        return {argv: head.trim()
          ? ['restore', '--staged', '--', ...paths]
          : ['rm', '--cached', '-f', '--', ...paths]};
      }
    },
    commit: {
      risk: 'normal', refresh: ['refs', 'status', 'commits'],
      build: params => {
        const message = typeof params.message === 'string' ? params.message.trim() : '';
        if (!message) throw fail('提交说明不能为空');
        return {argv: params.amend ? ['commit', '--amend', '-F', '-'] : ['commit', '-F', '-'], input: message + '\n'};
      }
    },
    discard: {
      risk: 'destructive', refresh: ['status'],
      build: params => ({argv: params.untracked
        ? ['clean', '-f', '--', ...safePaths(params.paths)]
        : ['restore', '--worktree', '--', ...safePaths(params.paths)]})
    },
    'stash-push': {
      risk: 'normal', refresh: ['stashes', 'status'],
      build: params => ({argv: ['stash', 'push', ...(params.includeUntracked ? ['-u'] : []),
        ...(params.message ? ['-m', String(params.message)] : [])]})
    },
    'stash-pop': {
      risk: 'normal', refresh: ['stashes', 'status', 'commits'],
      build: params => ({argv: ['stash', 'pop', safeRev(params.ref)]})
    },
    'stash-apply': {
      risk: 'normal', refresh: ['stashes', 'status'],
      build: params => ({argv: ['stash', 'apply', safeRev(params.ref)]})
    },
    'stash-drop': {
      risk: 'destructive', refresh: ['stashes', 'status'],
      build: params => ({argv: ['stash', 'drop', safeRev(params.ref)]})
    },
    fetch: {
      risk: 'normal', network: true, refresh: ['refs', 'status', 'commits'],
      build: params => ({argv: ['fetch', ...(params.remote ? [safeRev(params.remote)] : ['--all']),
        ...(params.prune ? ['--prune'] : [])]})
    },
    pull: {
      risk: 'normal', network: true, refresh: ['refs', 'status', 'commits'],
      build: params => ({argv: ['pull', '--no-edit', ...(params.remote ? [safeRev(params.remote)] : []),
        ...(params.branch ? [safeRev(params.branch)] : [])]})
    },
    push: {
      risk: 'normal', network: true, refresh: ['refs', 'status', 'commits'],
      build: params => ({argv: ['push', ...(params.force ? ['--force-with-lease'] : []),
        ...(params.remote ? [safeRev(params.remote)] : []), ...(params.branch ? [safeRev(params.branch)] : [])]})
    }
  };

  async function write(action, params = {}, options = {}) {
    const entry = actions[action];
    if (!entry) throw fail('不支持的操作');
    const {argv, input = ''} = await entry.build(params || {});
    if (argv.some(arg => arg === '--no-verify' || arg === '-n')) throw fail('不允许跳过 Git 钩子');
    const result = await execute(root, argv, input, {
      timeoutMs: entry.network ? NETWORK_TIMEOUT : WRITE_TIMEOUT, signal: options.signal
    });
    const conflicts = result.code === 0 ? [] : await conflictFiles();
    return {
      ok: result.code === 0, code: result.code, timedOut: result.timedOut, durationMs: result.durationMs,
      stdout: result.stdout, stderr: result.stderr, conflicts, refresh: entry.refresh
    };
  }

  return {root, refs, refresh, commits, commit, parents, files, patch, status, stashes, fileHistory, blame, stats, mergeBase, write, actions};
}
