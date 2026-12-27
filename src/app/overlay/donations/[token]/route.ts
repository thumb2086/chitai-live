// 2026-10-06：從 Prisma 改成 Neon HTTP（Workers 相容）。
// 與 overlay/{chat,stats,alerts,subtitles} 同一個原因：
// Prisma 7 的 query compiler 是 WASM，而 Workers 拒絕動態 WASM codegen。
// 這條是最後一條還在用 prisma.oBSSource 的 overlay 路由 —— 其餘 10 條
// 要嘛已改寫，要嘛本來就不碰 DB。
import { getOverlaySourceWithGoals } from "@/lib/db-http";


export async function generateStaticParams() {
  // This overlay page requires a token parameter from the URL.
  // Return empty array - token is dynamic and not pre-renderable.
  return [{ token: "demo-token" }];
}
export const dynamic = 'force-static';

export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const source = await getOverlaySourceWithGoals(token, "donation-goal");
    // enabled 的檢查已移進 getOverlaySource —— 停用的來源回 null，
    // 而 null 同時代表「token 不存在」與「已停用」，對呼叫端是同一件事。
    if (!source) return new Response("Not Found", { status: 404 });

    const goals = source.donationGoals;
    // R25（防禦性 escape）：emoji/title 是創作者設定值，不是觀眾輸入——
    // 但創作者帳號被盜時 overlay 不該變成注入跳板，照樣轉義。
    // 實體用字串拼接構造（避免任何寫入層對實體字面的干擾）。
    const AMP = String.fromCharCode(38);
    const ENT: Record<string, string> = {
      [AMP]: AMP + "amp;",
      "<": AMP + "lt;",
      ">": AMP + "gt;",
      '"': AMP + "quot;",
      "'": AMP + "#39;",
    };
    const esc = (s: unknown) =>
      String(s ?? "").replace(/[&<>"']/g, (ch) => ENT[ch] ?? ch);
    const goalHtml = goals.map((g: any) => {
      const pct = Math.min(100, Math.round((g.current / g.goal) * 100));
      return `<div style="background:rgba(0,0,0,0.7);border-radius:12px;padding:12px 16px;margin-bottom:8px">
<div style="display:flex;justify-content:space-between;margin-bottom:6px">
<span style="color:#fff;font-size:15px;font-weight:600">${esc(g.emoji)} ${esc(g.title)}</span>
<span style="color:#f0c35a;font-size:13px;font-weight:700">${pct}%</span>
</div>
<div style="height:8px;background:rgba(255,255,255,0.15);border-radius:999px;overflow:hidden">
<div id="g-${g.id}" style="width:${pct}%;height:100%;background:#f0c35a;border-radius:999px;transition:width 0.5s ease"></div>
</div>
<div style="display:flex;justify-content:space-between;margin-top:4px">
<span style="color:#fff;font-size:13px;font-weight:600">ZXC ${g.current.toLocaleString()}</span>
<span style="color:rgba(255,255,255,0.5);font-size:13px">目標 ZXC ${g.goal.toLocaleString()}</span>
</div></div>`;
    }).join("");

    const html = `<!DOCTYPE html>
<html style="margin:0;background:transparent;overflow:hidden">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:20px;font-family:'Inter','PingFang TC','Noto Sans TC','Microsoft JhengHei',system-ui,sans-serif;font-variant-numeric:tabular-nums">
<div id="root" style="position:fixed;bottom:30px;left:50%;transform:translateX(-50%);width:90%;max-width:600px;display:flex;flex-direction:column;gap:0">
${goalHtml}
</div>
<script>
setInterval(function(){
  fetch(window.location.href,{headers:{Accept:'application/json'}})
    .then(function(r){return r.text()})
    .then(function(html){
      var root=document.getElementById('root');
      if(root){root.innerHTML=html.match(/<div id="root">([\\s\\S]*?)<\\/div>/)?.[1]||root.innerHTML}
    }).catch(function(){});
},15000);
</script>
</body></html>`;

    return new Response(html, {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
    });
  } catch (e) {
    console.error("Donations overlay error:", e);
    return new Response("Internal Server Error", { status: 500 });
  }
}
