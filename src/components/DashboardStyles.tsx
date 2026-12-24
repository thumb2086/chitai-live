/**
 * Dashboard 樣式表。
 *
 * 這 9 個檔案（約 800KB）是控制中心專用的設計系統，原本掛在 root layout，
 * 等於連首頁、登入頁、公開個人頁、OBS 疊加層都把整包下載下來。
 * 現在只有 /dashboard 底下才會載入（React 會把 <link precedence> 提升到 head）。
 *
 * 這個 bundle 之所以拆成 8 份，是因為瀏覽器對單一樣式表有大小上限，
 * 超過會被靜默截斷（見 src/app/layout.tsx 的歷史註解）。
 */
const CSS_PARTS = [
  "/css/dashboard.00.css?v=20261220",
  "/css/dashboard.01.css?v=20261220",
  "/css/dashboard.02.css?v=20261220",
  "/css/dashboard.03.css?v=20261220",
  "/css/dashboard.04.css?v=20261220",
  "/css/dashboard.05.css?v=20261220",
  "/css/dashboard.06.css?v=20261220",
  "/css/dashboard.07.css?v=20261220",
  "/css/patch-dashboard.css?v=20261220",
  // 方向 C 後台淺色變體（2026-12-24）：最後載入，覆寫色彩層；只作用在 dashboard scope。
  "/css/patch-c-light.css?v=20261224",
];

export default function DashboardStyles() {
  return (
    <>
      {CSS_PARTS.map((href) => (
        <link key={href} rel="stylesheet" href={href} precedence="default" />
      ))}
    </>
  );
}
