import {App} from '@modelcontextprotocol/ext-apps/app-with-deps';
const panel=new App({name:'git-workbench',version:'1.3.0'},{},{autoResize:false});
let resolveLaunch,rejectLaunch;
const launched=new Promise((yes,no)=>{resolveLaunch=yes;rejectLaunch=no;});
panel.ontoolresult=result=>{
  const data=result._meta?.history;
  if(data?.session) resolveLaunch(data);
  else rejectLaunch(Error('无法打开项目，请重新点击 Git 工作台'));
};
panel.ontoolcancelled=()=>rejectLaunch(Error('打开已取消'));
const connected=panel.connect();
async function query(session,route,options={}) {
  const result=await panel.callServerTool({name:'read_workbench',arguments:{session,route,...options}});
  if(result.isError || !result._meta?.history) throw Error(result.content?.[0]?.text || '读取 Git 工作台失败');
  return result._meta.history;
}
window.gitWorkbenchApi=async(route,params={})=>{
  await connected;const {session}=await launched;
  const options={...params};
  for(const k of ['skip','parent','file','index']) if(k in options) options[k]=Number(options[k]);
  const data=await query(session,route,options);
  if(route!=='patch') return Response.json(data);
  const stream=data.stream;
  return new Response(new ReadableStream({
    async pull(controller){
      const page=await query(session,'next',{stream});
      if(page.done) controller.close();
      else controller.enqueue(Uint8Array.from(atob(page.bytes),c=>c.charCodeAt(0)));
    },
    cancel(){return query(session,'cancel',{stream}).catch(()=>{});}
  }));
};
window.gitWorkbenchWrite=async(action,params={},options={})=>{
  await connected;const {session}=await launched;
  const result=await panel.callServerTool({name:'write_workbench',arguments:{session,action,params}},{timeout:150000,signal:options.signal});
  if(result.isError||!result._meta?.history) throw Error(result.content?.[0]?.text||'操作没有完成');
  return result._meta.history;
};
