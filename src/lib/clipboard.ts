/**
 * 共用的剪貼簿複製工具。
 *
 * 為什麼要抽出來：多個頁面的「複製」按鈕各自直接呼叫
 * `navigator.clipboard.writeText(...)`，沒有 await、沒有 catch，
 * 一按下就先顯示「已複製」—— 在非安全環境（http）或權限被拒時
 * 會騙使用者，還會留下未處理的 Promise rejection。
 *
 * 規則：
 *   1. 先試 `navigator.clipboard.writeText`（需要安全環境與權限）。
 *   2. 失敗或不存在時，退回 `document.execCommand("copy")`（暫存 textarea）。
 *   3. 只有真正複製成功才回傳 `true`；呼叫端必須等到 `true` 才顯示「已複製」。
 */

/** 複製失敗時給使用者看的統一訊息。 */
export const COPY_FAILED_MESSAGE = "複製失敗，請手動選取內容複製。";

/**
 * 把文字複製到剪貼簿，成功回傳 `true`，失敗回傳 `false`（不丟例外）。
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;

  // 1) 現代 Clipboard API（非同步）
  try {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 權限被拒、非安全環境（http）或文件未取得焦點時會丟錯，改走後備方案。
  }

  // 2) 後備：暫存 textarea + document.execCommand("copy")
  if (typeof document === "undefined") return false;
  const body = document.body;
  if (!body) return false;

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  // 不能 display:none（無法選取），放在畫面外但仍在 layout 內。
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";

  const previousFocus = document.activeElement as HTMLElement | null;
  body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    if (typeof document.execCommand !== "function") return false;
    return document.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    // 還原原本的焦點，避免焦點留在已被移除的節點。
    if (previousFocus && typeof previousFocus.focus === "function") {
      try {
        previousFocus.focus();
      } catch {}
    }
  }
}
