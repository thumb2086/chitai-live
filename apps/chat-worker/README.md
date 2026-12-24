# chat-worker — 平台聊天自動匯入

每分鐘由 cron 觸發，把 Twitch / YouTube 已連線帳號的聊天匯入 D1 的 `chat_messages`。

## 流程

1. 讀 `platform_connections`（`connected = 1` 且 `access_token IS NOT NULL`）。
2. **Twitch**：IRC over WebSocket（`irc-ws.chat.twitch.tv`）
   `CAP REQ :twitch.tv/tags twitch.tv/commands` → `PASS oauth:<token>` →
   `NICK <login>` → `JOIN #<login>`，收集 `TWITCH_WINDOW_SECONDS` 秒後關閉。
   token 過期時用 `TWITCH_CLIENT_ID/SECRET` + refresh token 更新並寫回 D1。
3. **YouTube**：`liveBroadcasts(mine=true, broadcastStatus=active)` 找直播 →
   `liveChat/messages` 抓一頁（`pageToken` 存回 D1 續傳）。
   token 過期時用 `YOUTUBE_CLIENT_ID/SECRET` 更新。
4. 訊息寫進 `chat_messages`：
   `platform` / `channel_name` / `source_user_name` / `source_message_id`
   （migration `008_chat_import.sql`），同一則訊息靠唯一索引只寫一次。

單一頻道失敗只記錄，不會讓 cron 或整輪失敗；沒有已連線帳號時回傳 0 並跳過。

## 秘密（`wrangler secret put`）

| 名稱 | 用途 |
|---|---|
| `CHAT_WORKER_KEY` | HTTP 入口驗證（cron 不需要） |
| `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` | 更新 Twitch token |
| `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` | 更新 YouTube token |

## 部署

```powershell
$env:CLOUDFLARE_ACCOUNT_ID='2513d9129183c9319ad07b504251a69b'
cd apps\chat-worker
npx wrangler deploy
```

migration 要先套用到 D1：

```powershell
npx wrangler d1 execute chitai-live --remote --file ..\..\migrations\008_chat_import.sql
```

## HTTP 入口（全部需要金鑰）

```powershell
# Authorization: Bearer <CHAT_WORKER_KEY>
Invoke-RestMethod https://<worker>.workers.dev/run -Headers @{ Authorization = "Bearer $key" }
```

- `GET /`：Worker 資訊
- `GET /run`：立刻跑一輪並回傳摘要（`?window=10` 可縮短 Twitch 收集視窗，方便測試）

## 限制

- **cron 是輪詢，不是常駐連線**：Twitch 只收到收集視窗內的訊息，
  視窗外的聊天會漏掉。要完全不漏需要 Durable Object 常駐 WebSocket。
- **OAuth scope**：現有 Twitch 授權只有 `user:read:email`（讀聊天要 `chat:read`），
  YouTube 只有 `youtube.readonly`（`liveChat/messages` 要 `youtube.force-ssl`）。
  使用者需重新授權，否則每輪都會記錄權限錯誤後跳過。
- **免費額度**：cron 1,440 次/日（上限 10 萬）；`MAX_MESSAGES_PER_RUN=50`
  讓 D1 寫入最多 72,000 列/日（上限 10 萬）。
