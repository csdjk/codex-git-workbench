import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod/v3';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {readFile, stat} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const folder=path.dirname(process.argv[1]);
const loadLocal=name=>import(pathToFileURL(path.join(folder,name)).href);
const targetSchema=z.object({
  kind:z.enum(['commit','range','stash','worktree']),
  id:z.string().optional(),parent:z.number().int().safe().nonnegative().optional(),
  a:z.string().optional(),b:z.string().optional(),three:z.boolean().optional(),
  ref:z.string().optional(),stage:z.enum(['staged','unstaged','untracked']).optional(),path:z.string().optional()
}).optional();
const filterSchema=z.object({q:z.string().optional(),author:z.string().optional(),since:z.string().optional(),until:z.string().optional(),path:z.string().optional()}).optional();
async function main() {
  const {repository}=await loadLocal('../git.mjs');
  const {workspaceDirectory,projectChoices}=await loadLocal('./context.mjs');
  const mcp=new McpServer({name:'git_workbench',version:'1.3.0'});
  const uri='ui://git-workbench/panel.html';
  const views=new Map();
  const annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:false};
  const data=value=>({content:[],_meta:{history:value}});
  const describe=async v=>{
    const repo=v.repo;
    const info=repo?await repo.refs():null;
    return {name:repo?path.basename(repo.root):'',root:repo?.root||'',head:info?.head||'',sha:info?.sha||'',detached:!!info?.detached,
      refs:info?info.refs:[],choices:v.choices.map(({name,path:root},index)=>({name,path:root,index}))};
  };
  function stopStream(stream) {
    stream.git.kill();
    stream.git.stdout.destroy();
  }
  function clearStreams(view) {
    view.generation++;
    for(const stream of view.streams.values()) stopStream(stream);
    view.streams.clear();
  }
  function expire(key,view) {
    clearStreams(view);
    views.delete(key);
  }
  setInterval(()=>{for(const [k,v] of views) if(!v.busy && Date.now()-v.last>2*60*60*1000) expire(k,v);},60000).unref();
  mcp.server.onclose=()=>{for(const [key,view] of views) expire(key,view);};
  const uiFolder=path.join(folder,'..','ui');
  const assetPaths=['index.html','style.css','view.js'].map(name=>path.join(uiFolder,name)).concat(path.join(folder,'widget.js'));
  const assets=[];
  let panelCache;
  mcp.registerResource('git-workbench',uri,{mimeType:'text/html;profile=mcp-app'},async()=>{
    const current=await Promise.all(assetPaths.map(async(file,index)=>{
      const info=await stat(file,{bigint:true});
      const key=info.mtimeNs+':'+info.ctimeNs+':'+info.size;
      let asset=assets[index];
      if(!asset || asset.key!==key){
        asset={key,text:readFile(file,'utf8')};
        assets[index]=asset;
        asset.text.catch(()=>{if(assets[index]===asset) assets[index]=undefined;});
      }
      return {key,text:await asset.text};
    }));
    const key=current.map(asset=>asset.key).join('|');
    if(panelCache?.key===key) return panelCache.result;
    const [html,css,js,bridge]=current.map(asset=>asset.text);
    const inline=s=>s.replace(/<\/script/gi,'<\\/script');
    const text=html.replace(/<link rel="stylesheet" href="style.css">/,()=>'<style>'+css+'</style>')
      .replace(/<script type="module" src="view.js"><\/script>/,()=>'<script type="module">'+inline(bridge)+'\n'+inline(js)+'</script>');
    const result={contents:[{uri,mimeType:'text/html;profile=mcp-app',text}]};
    panelCache={key,result};
    return result;
  });
  mcp.registerTool('open_workbench',{title:'打开 Git 工作台',description:'打开当前项目的 Git 工作台。path 传入当前对话的工作目录（绝对路径），不确定时省略。',inputSchema:{path:z.string().optional()},annotations,
    _meta:{ui:{resourceUri:uri,visibility:['model','app']},'openai/outputTemplate':uri,'openai/ui':{entrypoints:[{type:'thread'}]}}},
    async (args,request)=>{
      const cwd=await workspaceDirectory(mcp.server,args.path,request._meta);
      const repo=cwd?await repository(cwd).catch(()=>null):null;
      const session=randomUUID();
      const view={repo,choices:await projectChoices(),streams:new Map(),last:Date.now(),busy:false,generation:0};
      views.set(session,view);
      return data({session,...await describe(view)});
  });
  mcp.registerTool('read_workbench',{title:'读取 Git 工作台',description:'为已打开的 Git 工作台面板读取分支、提交、文件差异、工作区状态、暂存和统计。',
    annotations,inputSchema:{session:z.string(),route:z.enum(['choose','project','refresh','commits','commit','files','patch','next','cancel','status','stashes','file-history','blame','stats','merge-base']),
      ref:z.string().optional(),skip:z.number().int().safe().nonnegative().optional(),id:z.string().optional(),parent:z.number().int().safe().nonnegative().optional(),
      file:z.number().int().safe().nonnegative().optional(),index:z.number().int().safe().nonnegative().optional(),stream:z.string().optional(),
      target:targetSchema,filter:filterSchema,path:z.string().optional(),start:z.number().int().safe().positive().optional(),
      count:z.number().int().safe().positive().optional(),a:z.string().optional(),b:z.string().optional()},
    _meta:{ui:{visibility:['app']},'openai/widgetAccessible':true}},
    async q=>{
      const v=views.get(q.session);
      if(!v) throw Error('请重新打开 Git 工作台');
      v.last=Date.now();
      if(q.route==='choose'){
        if(v.busy) throw Error('上一个操作还在执行，请稍候再试');
        v.busy=true;
        try {
          const dir=v.choices[q.index]?.path;
          if(!dir) throw Error('请选择当前列表中的项目');
          const next=await repository(dir).catch(()=>null);
          if(!next) throw Error('这个项目不是 Git 仓库');
          clearStreams(v);
          v.repo=next;
          return data(await describe(v));
        } finally {v.busy=false;v.last=Date.now();}
      }
      const repo=v.repo;
      if(q.route==='project') return data(await describe(v));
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
        if(v.busy) throw Error('上一个操作还在执行，请稍候再试');
        const generation=v.generation;
        const git=await repo.patch(q.target,q.file??0);
        if(views.get(q.session)!==v || v.generation!==generation){stopStream({git});throw Error('项目已更新，请重新选择文件');}
        const stream=randomUUID();
        git.stderr.resume();
        const closed=new Promise(resolve=>{git.on('error',()=>resolve(false));git.on('close',code=>resolve(code===0));});
        const iter=git.stdout[Symbol.asyncIterator]();
        // Start the readable listener before child exit can drain an unused pipe.
        // Retain one chunk only; settle errors now in case this stream is cancelled.
        const first=iter.next().then(chunk=>({chunk}),error=>({error}));
        v.streams.set(stream,{git,closed,iter,first});
        return data({stream});
      }
      const s=v.streams.get(q.stream);
      if(!s) throw Error('请重新选择文件');
      if(q.route==='cancel'){stopStream(s);v.streams.delete(q.stream);return data({});}
      try {
        const first=s.first;
        s.first=null;
        const settled=first?await first:null;
        if(settled && 'error' in settled) throw settled.error;
        const chunk=settled?settled.chunk:await s.iter.next();
        if(v.streams.get(q.stream)!==s) throw Error('项目已更新，请重新选择文件');
        if(chunk.done){v.streams.delete(q.stream);if(!await s.closed) throw Error('Git 读取差异失败');}
        return data({done:chunk.done,bytes:chunk.value?.toString('base64')});
      } catch(error){v.streams.delete(q.stream);stopStream(s);throw error;}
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
      const repo=v.repo;
      clearStreams(v);
      try {
        const result=await repo.write(q.action,q.params||{},{signal:extra?.signal});
        await repo.refresh();
        return data({...result,project:await describe(v)});
      } finally {v.busy=false;v.last=Date.now();}
  });
  await mcp.connect(new StdioServerTransport());
}
main().catch(e=>{console.error(e);process.exitCode=1;});
