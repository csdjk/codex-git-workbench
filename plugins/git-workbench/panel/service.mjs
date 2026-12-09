import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const folder=path.dirname(process.argv[1]);
const loadLocal=name=>import(pathToFileURL(path.join(folder,name)).href);
const targetSchema=z.object({
  kind:z.enum(['commit','range','stash','worktree']),
  id:z.string().optional(),parent:z.number().int().nonnegative().optional(),
  a:z.string().optional(),b:z.string().optional(),three:z.boolean().optional(),
  ref:z.string().optional(),stage:z.enum(['staged','unstaged','untracked']).optional(),path:z.string().optional()
}).optional();
const filterSchema=z.object({q:z.string().optional(),author:z.string().optional(),since:z.string().optional(),until:z.string().optional(),path:z.string().optional()}).optional();
async function main() {
  const {repository}=await loadLocal('../git.mjs');
  const {workspaceDirectory,projectChoices}=await loadLocal('./context.mjs');
  const mcp=new McpServer({name:'git_workbench',version:'1.1.2'});
  const uri='ui://git-workbench/panel.html';
  const views=new Map();
  const annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:false};
  const data=value=>({content:[],_meta:{history:value}});
  const describe=async v=>{
    const info=v.repo?await v.repo.refs():null;
    return {name:v.repo?path.basename(v.repo.root):'',root:v.repo?.root||'',head:info?.head||'',detached:!!info?.detached,
      refs:info?info.refs:[],choices:v.choices.map(({name,path:root},index)=>({name,path:root,index}))};
  };
  function expire(key,view) {
    for(const stream of view.streams.values()) stream.git.kill();
    views.delete(key);
  }
  setInterval(()=>{for(const [k,v] of views) if(Date.now()-v.last>2*60*60*1000) expire(k,v);},60000).unref();
  const uiFolder=path.join(folder,'..','ui');
  mcp.registerResource('git-workbench',uri,{mimeType:'text/html;profile=mcp-app'},async()=>{
    const [html,css,js,bridge]=await Promise.all([readFile(path.join(uiFolder,'index.html'),'utf8'),
      readFile(path.join(uiFolder,'style.css'),'utf8'),readFile(path.join(uiFolder,'view.js'),'utf8'),readFile(path.join(folder,'widget.js'),'utf8')]);
    const inline=s=>s.replace(/<\/script/gi,'<\\/script');
    const text=html.replace(/<link rel="stylesheet" href="style.css">/,()=>'<style>'+css+'</style>')
      .replace(/<script type="module" src="view.js"><\/script>/,()=>'<script type="module">'+inline(bridge)+'\n'+inline(js)+'</script>');
    return {contents:[{uri,mimeType:'text/html;profile=mcp-app',text}]};
  });
  mcp.registerTool('open_workbench',{title:'打开 Git 工作台',description:'打开当前项目的 Git 工作台。path 传入当前对话的工作目录（绝对路径），不确定时省略。',inputSchema:{path:z.string().optional()},annotations,
    _meta:{ui:{resourceUri:uri,visibility:['model','app']},'openai/outputTemplate':uri,'openai/ui':{entrypoints:[{type:'thread'}]}}},
    async args=>{
      const cwd=await workspaceDirectory(mcp.server,args.path);
      const repo=cwd?await repository(cwd).catch(()=>null):null;
      const session=randomUUID();
      const view={repo,choices:await projectChoices(),streams:new Map(),last:Date.now(),busy:false};
      views.set(session,view);
      return data({session,...await describe(view)});
  });
  mcp.registerTool('read_workbench',{title:'读取 Git 工作台',description:'为已打开的 Git 工作台面板读取分支、提交、文件差异、工作区状态、暂存和统计。',
    annotations,inputSchema:{session:z.string(),route:z.enum(['choose','project','refresh','commits','commit','files','patch','next','cancel','status','stashes','file-history','blame','stats','merge-base']),
      ref:z.string().optional(),skip:z.number().int().nonnegative().optional(),id:z.string().optional(),parent:z.number().int().nonnegative().optional(),
      file:z.number().int().nonnegative().optional(),index:z.number().int().nonnegative().optional(),stream:z.string().optional(),
      target:targetSchema,filter:filterSchema,path:z.string().optional(),start:z.number().int().positive().optional(),
      count:z.number().int().positive().optional(),a:z.string().optional(),b:z.string().optional()},
    _meta:{ui:{visibility:['app']},'openai/widgetAccessible':true}},
    async q=>{
      const v=views.get(q.session);
      if(!v) throw Error('请重新打开 Git 工作台');
      v.last=Date.now();
      if(q.route==='choose'){
        const dir=v.choices[q.index]?.path;
        if(!dir) throw Error('请选择当前列表中的项目');
        const next=await repository(dir).catch(()=>null);
        if(!next) throw Error('这个项目不是 Git 仓库');
        v.repo=next;
      }
      const repo=v.repo;
      if(q.route==='project'||q.route==='choose') return data(await describe(v));
      if(!repo) throw Error('请先选择 Git 项目');
      if(q.route==='refresh'){await repo.refresh();return data(await describe(v));}
      if(q.route==='commits') return data(await repo.commits({ref:q.ref||'',skip:q.skip??0,filter:q.filter||{}}));
      if(q.route==='commit') return data(await repo.commit(q.id));
      if(q.route==='files') return data(await repo.files(q.target));
      if(q.route==='status') return data(await repo.status());
      if(q.route==='stashes') return data(await repo.stashes());
      if(q.route==='file-history') return data(await repo.fileHistory(q.path,q.ref||'',q.skip??0));
      if(q.route==='blame') return data(await repo.blame(q.path,q.ref||'',q.start??1,q.count??200));
      if(q.route==='stats') return data(await repo.stats(q.ref||''));
      if(q.route==='merge-base') return data({base:await repo.mergeBase(q.a,q.b)});
      if(q.route==='patch') {
        const git=await repo.patch(q.target,q.file??0);
        const stream=randomUUID();
        git.stderr.resume();
        const closed=new Promise(resolve=>{git.on('error',()=>resolve(false));git.on('close',code=>resolve(code===0));});
        v.streams.set(stream,{git,closed,iter:git.stdout[Symbol.asyncIterator]()});
        return data({stream});
      }
      const s=v.streams.get(q.stream);
      if(!s) throw Error('请重新选择文件');
      if(q.route==='cancel'){s.git.kill();v.streams.delete(q.stream);return data({});}
      const chunk=await s.iter.next();
      if(chunk.done){v.streams.delete(q.stream);if(!await s.closed) throw Error('Git 读取差异失败');}
      return data({done:chunk.done,bytes:chunk.value?.toString('base64')});
  });
  mcp.registerTool('write_workbench',{title:'执行 Git 操作',description:'为已打开的 Git 工作台面板执行 Git 写操作，例如切换分支、提交、拉取和推送。',
    annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true},
    inputSchema:{session:z.string(),action:z.string(),params:z.record(z.string(),z.unknown()).optional()},
    _meta:{ui:{visibility:['app']},'openai/widgetAccessible':true}},
    async (q,extra)=>{
      const v=views.get(q.session);
      if(!v) throw Error('请重新打开 Git 工作台');
      if(!v.repo) throw Error('请先选择 Git 项目');
      if(v.busy) throw Error('上一个操作还在执行，请稍候再试');
      v.busy=true;v.last=Date.now();
      try {
        const result=await v.repo.write(q.action,q.params||{},{signal:extra?.signal});
        for(const stream of v.streams.values()) stream.git.kill();
        v.streams.clear();
        await v.repo.refresh();
        return data({...result,project:await describe(v)});
      } finally {v.busy=false;v.last=Date.now();}
  });
  await mcp.connect(new StdioServerTransport());
}
main().catch(e=>{console.error(e);process.exitCode=1;});
