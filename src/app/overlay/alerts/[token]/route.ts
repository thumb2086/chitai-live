import { getOverlaySource } from "@/lib/db-http";


export async function generateStaticParams() {
  // This overlay page requires a token parameter from the URL.
  // Return empty array - token is dynamic and not pre-renderable.
  return [{ token: "demo-token" }];
}
export const dynamic = 'force-static';

export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const source = await getOverlaySource(token, "donation-alert");
    if (!source) return new Response("Not Found", { status: 404 });
    const demoMode = source.user.demoMode;
    console.error("Alerts overlay demoMode:", demoMode);

    const html = `<!DOCTYPE html>
<html style="margin:0;background:transparent;overflow:hidden">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;font-family:'Inter','PingFang TC','Noto Sans TC','Microsoft JhengHei',system-ui,sans-serif;font-variant-numeric:tabular-nums">
<div id="alert-container" style="position:fixed;top:80px;left:50%;transform:translateX(-50%);width:90%;max-width:500px;display:flex;flex-direction:column;align-items:center;gap:12px"></div>
<script>
(function(){ var container=document.getElementById('alert-container');
  var apiBase=window.location.origin, obsToken="${token}";
  var lastTime=localStorage.getItem('sf_alerts_last')||'';

  function esc(s){var d=document.createElement('div');d.textContent=String(s==null?'':s);return d.innerHTML;}
  function showAlert(a){
    var el=document.createElement('div');
    el.style.cssText='display:flex;align-items:center;gap:14px;background:rgba(0,0,0,0.85);border-radius:16px;padding:16px 24px;min-width:320px;transform:translateY(20px);opacity:0;transition:all 0.5s ease;border:1px solid rgba(240,195,90,0.3)';
    // R25：捐贈者名稱與留言是外部輸入——一律 esc 過才進 innerHTML（XSS 修復）。
    el.innerHTML='<div style="width:44px;height:44px;border-radius:50%;background:#f0c35a;display:flex;align-items:center;justify-content:center;font-size:18px;font-weight:bold;color:#0a0b0e;flex-shrink:0">'+esc(a.name).charAt(0)+'</div><div style="flex:1;min-width:0"><div style="color:#fff;font-size:15px;font-weight:600">'+esc(a.name)+'</div><div style="color:rgba(255,255,255,0.6);font-size:13px">'+esc(a.msg)+'</div></div><div style="color:#f0c35a;font-size:20px;font-weight:800;flex-shrink:0;font-family:\'JetBrains Mono\',ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums">'+esc(a.amount)+' '+esc(a.token)+'</div>';
    container.appendChild(el);
    requestAnimationFrame(function(){el.style.transform='translateY(0)';el.style.opacity='1'});
    setTimeout(function(){el.style.transform='translateY(-10px)';el.style.opacity='0';setTimeout(function(){el.remove()},500)},4000);
  }

  // On first load: record latest timestamp, NEVER show old donations
  function init(){
    fetch(apiBase+'/api/v1/zixi-donations?status=confirmed&token='+obsToken)
      .then(function(r){return r.json()}).then(function(d){
        if(d.donations&&d.donations.length>0){
          var latest=d.donations[0];
          var t=latest.createdAt||'';
          if(t>lastTime){lastTime=t;localStorage.setItem('sf_alerts_last',t);}
        }
      }).catch(function(){});
  }
  init();

  // Poll for NEW donations only (after lastTime)
  setInterval(function(){
    var url=apiBase+'/api/v1/zixi-donations?status=confirmed&token='+obsToken;
    if(lastTime) url+='&after='+encodeURIComponent(lastTime);
    fetch(url).then(function(r){return r.json()}).then(function(d){
      if(d.donations) for(var i=0;i<d.donations.length;i++){
        var dd=d.donations[i];
        var t=dd.createdAt||'';
        if(t<=lastTime) continue;
        var donorName=dd.donorName||(dd.donorAddress?dd.donorAddress.slice(0,4)+'...'+dd.donorAddress.slice(-4):'匿名');
        showAlert({name:donorName,amount:dd.amount,token:dd.token,msg:dd.message||'感謝贊助！'});
        if(t>lastTime){lastTime=t;localStorage.setItem('sf_alerts_last',t);}
      }
    }).catch(function(){});
  },30000);

  ${demoMode ? `
  var samples=[{name:"小美",amount:300,token:"ZXC",msg:"加油！最喜歡你的台了 💖"},{name:"匿名贊助",amount:1000,token:"ZXC",msg:"繼續努力！"},{name:"直播迷",amount:200,token:"ZXC",msg:"好看！"}];
  setTimeout(function(){setInterval(function(){showAlert(samples[Math.floor(Math.random()*samples.length)]);},7000);},5000);` : ''}
})();
</script>
</body></html>`;

    return new Response(html, {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
    });
  } catch (e) {
    console.error("Alerts overlay error:", e);
    return new Response("Internal Server Error", { status: 500 });
  }
}
