/**
 * OBS / Overlay URL 遮蔽。
 *
 * 目的：畫面上預設只顯示遮蔽後的網址，完整 token 只留在 React state 裡，
 * 只有使用者按下「複製」或明確按眼睛圖示顯示時才用到。
 *
 * 不要在 DOM 文字裡放入完整 token：連 `title`、`aria-label` 也不放。
 */
export const OVERLAY_TOKEN_MASK = "••••••••••••";

/** 把網址中的 overlay token 換成遮蔽字串，其餘（origin、/overlay/<類型>/）保持不變。 */
export function maskOverlayUrl(url: string): string {
  if (!url) return "";

  // 1) /overlay/<類型>/<token>（可帶 query / hash）
  const pathMatch = url.match(/^(.*\/overlay\/[^/?#]+\/)([^/?#]+)(.*)$/);
  if (pathMatch) {
    return `${pathMatch[1]}${OVERLAY_TOKEN_MASK}${pathMatch[3].replace(/([?&]token=)[^&#]*/g, `$1${OVERLAY_TOKEN_MASK}`)}`;
  }

  // 2) 其他地方可能用 ?token= 或 &token=
  if (/[?&]token=/.test(url)) {
    return url.replace(/([?&]token=)[^&#]*/g, `$1${OVERLAY_TOKEN_MASK}`);
  }

  // 3) 認不得格式時保守處理：把最後一段路徑換掉（不露出可能含 token 的片段）
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/");
    if (parts.length > 1 && parts[parts.length - 1]) {
      parts[parts.length - 1] = OVERLAY_TOKEN_MASK;
      u.pathname = parts.join("/");
      return u.toString();
    }
  } catch {}
  return OVERLAY_TOKEN_MASK;
}
