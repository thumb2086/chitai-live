// slow-mode.ts — 慢速模式的判斷核心（聊天室設定的一個值，兩條傳訊路徑共用）。
//
// 為什麼要抽出來：chat_log（疊加層聊天）與站內直播聊天是兩張不同的表，
// 但「幾秒內不能再講」的規則必須完全一致，否則同一個觀眾在兩邊會有不同待遇。
// 這個模組只做純判斷（不碰 DB），所以可以單獨測試邊界。

export interface SlowModeDecision {
  blocked: boolean;
  /** 被擋時要等幾秒（至少 1）。 */
  retryAfter?: number;
  /** 給使用者看的繁體中文錯誤訊息。 */
  message?: string;
}

/**
 * @param slowSeconds 設定的慢速秒數（0 = 關閉）
 * @param ageSeconds  同一發言者上一則訊息距今幾秒（沒有上一則就傳 null）
 */
export function slowModeDecision(slowSeconds: number, ageSeconds: number | null | undefined): SlowModeDecision {
  const slow = Number(slowSeconds);
  if (!Number.isFinite(slow) || slow <= 0) return { blocked: false };

  const age = Number(ageSeconds);
  // 沒有上一則、年齡不是數字、或時鐘歪掉（負值）都放行：
  // 寧可偶爾漏擋，也不要因為資料異常讓整個聊天室永遠不能講話。
  if (ageSeconds === null || ageSeconds === undefined || !Number.isFinite(age) || age < 0) {
    return { blocked: false };
  }
  if (age >= slow) return { blocked: false };

  const retryAfter = Math.max(1, Math.ceil(slow - age));
  return {
    blocked: true,
    retryAfter,
    message: `慢速模式：每 ${slow} 秒只能傳一則訊息，請再等 ${retryAfter} 秒。`,
  };
}
