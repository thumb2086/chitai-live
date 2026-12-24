/**
 * 品牌標誌（2026-12-20）。
 *
 * 原本到處都是 <img src="/logo.svg">，而 public/logo.svg 與
 * public/livio-logo.svg 是同一顆檔案（MD5 相同）—— 也就是說整個站一直掛著
 * 參考站的 logo。這裡改成自己的火焰標誌（熾 = 火），墨黑底 + 翡翠綠，
 * 跟 dashboard 的 --ic-brand-accent 同一個色。
 *
 * 用 inline SVG 而不是圖檔：16px 的 favicon 到 96px 的 hero 都清晰，
 * 也不必再多一個要同步的 public 檔案。
 */

type Props = {
  size?: number;
  /** 加上「熾台 CHITAI」文字 */
  wordmark?: boolean;
  /** 深色背景上用（文字轉白） */
  inverse?: boolean;
  className?: string;
};

export default function BrandMark({ size = 28, wordmark = false, inverse = false, className = "" }: Props) {
  const mark = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block", flex: "0 0 auto" }}
    >
      <defs>
        <linearGradient id="ct-flame-mark" x1="20%" y1="100%" x2="80%" y2="0%">
          <stop offset="0%" stopColor="#065f46" />
          <stop offset="55%" stopColor="#059669" />
          <stop offset="100%" stopColor="#34d399" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill="#0d111a" />
      <path d="M34 10c1 7 6 10 9 15 3 5 4 8 4 12a15 15 0 0 1-30 0c0-6 3-10.5 7-14.5 2-2 3.5-4 4-6 2 3 3 5.5 3 8 2-2.5 3-7.5 3-14.5Z" fill="url(#ct-flame-mark)" />
      <path d="M32 32c1.5 3 4 4.5 4 7.5a4 4 0 0 1-8 0c0-3 2.5-4.5 4-7.5Z" fill="#d1fae5" />
    </svg>
  );

  if (!wordmark) return mark;

  return (
    <span className={`ct-brand${inverse ? " is-inverse" : ""}${className ? ` ${className}` : ""}`}>
      {mark}
      <span className="ct-brand-text">
        <strong>熾台</strong>
        <span>CHITAI</span>
      </span>
    </span>
  );
}
