// 結構化日誌。呼叫端負責只放「不含 token」的欄位。

export function log(event: string, data: Record<string, unknown> = {}): void {
  console.log(`[chat-worker] ${event} ${JSON.stringify(data)}`);
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
