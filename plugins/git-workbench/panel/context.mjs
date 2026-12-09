import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const home=process.env.CODEX_HOME || path.join(homedir(),'.codex');

export async function projectChoices() {
  try {
    const state=JSON.parse(await readFile(path.join(home,'.codex-global-state.json'),'utf8'));
    const selected=state['selected-project']?.projectId;
    const roots=new Map();
    for(const project of Object.values(state['local-projects'] || {}))
      for(const root of project.rootPaths || [])
        if(path.isAbsolute(root) && !roots.has(root))
          roots.set(root,{name:project.name || path.basename(root),path:root,selected:project.id===selected});
    return [...roots.values()];
  } catch {return [];}
}

export async function workspaceDirectory(server, requested) {
  if(typeof requested==='string' && requested.trim()) return path.resolve(requested.trim());
  if(server.getClientCapabilities()?.roots) {
    try {
      const {roots}=await server.listRoots({}, {timeout:2500});
      if(roots.length===1 && roots[0].uri.startsWith('file:')) return fileURLToPath(roots[0].uri);
      if(roots.length>1) return null;
    } catch {}
  }
  return (await projectChoices()).find(choice=>choice.selected)?.path || process.cwd();
}
