import {readFile, readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const home=process.env.CODEX_HOME || path.join(homedir(),'.codex');

export async function projectChoices() {
  try {
    const state=JSON.parse(await readFile(path.join(home,'.codex-global-state.json'),'utf8'));
    const roots=new Map();
    for(const project of Object.values(state['local-projects'] || {}))
      for(const root of project.rootPaths || [])
        if(path.isAbsolute(root) && !roots.has(root))
          roots.set(root,{name:project.name || path.basename(root),path:root});
    return [...roots.values()];
  } catch {return [];}
}

function absoluteDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
  if (process.platform === 'win32') {
    if (value.startsWith('\\\\?\\UNC\\')) return '\\\\' + value.slice(8);
    if (/^\\\\\?\\[A-Za-z]:\\/.test(value)) return value.slice(4);
  }
  return value;
}

function requestThread(meta) {
  let turn = meta?.['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { turn = null; }
  }
  return meta?.thread_id ?? meta?.threadId ?? meta?.['openai/threadId'] ?? turn?.thread_id;
}

async function threadDirectory(id) {
  if (typeof id !== 'string' || !id) return null;
  // A relocated state store can coexist with an older copy under CODEX_HOME.
  const directories = process.env.CODEX_SQLITE_HOME
    ? [process.env.CODEX_SQLITE_HOME]
    : [path.join(home, 'sqlite'), home];
  for (const directory of directories) {
    const files = await readdir(directory).catch(() => []);
    const versions = files.map(name => /^state_(\d+)\.sqlite$/.exec(name)).filter(Boolean);
    if (!versions.length) continue;
    const [filename] = versions.sort((a,b) => Number(b[1]) - Number(a[1]))[0];
    let db;
    try {
      const {DatabaseSync} = await import('node:sqlite');
      db = new DatabaseSync(path.join(directory, filename), {readOnly:true});
      return absoluteDirectory(db.prepare('SELECT cwd FROM threads WHERE id = ?').get(id)?.cwd);
    } catch { return null; }
    finally { db?.close(); }
  }
  return null;
}

export async function workspaceDirectory(server, requested, meta) {
  if (requested !== undefined) return absoluteDirectory(requested);
  const thread = requestThread(meta);
  if (thread) return threadDirectory(thread);
  if(server.getClientCapabilities()?.roots) {
    try {
      const {roots}=await server.listRoots({}, {timeout:2500});
      if(roots.length===1 && roots[0].uri.startsWith('file:')) return fileURLToPath(roots[0].uri);
      if(roots.length>1) return null;
    } catch {}
  }
  return null;
}
