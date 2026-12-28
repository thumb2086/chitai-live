"use client";

import { useEffect, useState } from "react";

/**
 * ThemeToggle - uiverse.io 風格的亮暗切換
 * 支援 light / dark / system 三種模式
 * 玻璃質感、spring 動畫、完整無障礙
 */

// R34（lint 修復）：applyTheme 提到元件外（純 DOM 操作、無 hook 依賴）
// ——原本宣告在 effect 之後，effect 內引用觸發 react-hooks/immutability
//（宣告前存取）；函式本身與 this/狀態無關，提取即安全。
const applyTheme = (dark: boolean) => {
  const root = document.documentElement;
  root.setAttribute("data-theme", dark ? "dark" : "light");
  localStorage.setItem("chitai_theme_actual", dark ? "dark" : "light");
};

export default function ThemeToggle() {
  const [isDark, setIsDark] = useState(false);
  const [mode, setMode] = useState<"light" | "dark" | "system">("system" as const);
  const [_isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    const saved = (localStorage.getItem("chitai_theme") as "light" | "dark" | "system") || "system";
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 掛載初始化／訂閱回呼 setState，改寫為衍生狀態會改變時序（行為凍結）
    setMode(saved);
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const dark = saved === "system" ? prefersDark : saved === "dark";
    setIsDark(dark);
    applyTheme(dark);
  }, []);

  useEffect(() => {
    if (mode !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (e: MediaQueryListEvent) => {
      const dark = e.matches;
      setIsDark(dark);
      applyTheme(dark);
    };
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, [mode]);

  const toggleDark = () => {
    const next = !isDark;
    setIsDark(next);
    if (mode === "system") {
      setMode(next ? "dark" : "light");
      localStorage.setItem("chitai_theme", next ? "dark" : "light");
    } else {
      localStorage.setItem("chitai_theme", next ? "dark" : "light");
    }
    applyTheme(next);
  };

  const _setModeHandler = (m: "light" | "dark" | "system") => {
    setMode(m);
    localStorage.setItem("chitai_theme", m);
    if (m === "system") {
      const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      setIsDark(prefersDark);
      applyTheme(prefersDark);
    } else {
      setIsDark(m === "dark");
      applyTheme(m === "dark");
    }
    setIsOpen(false);
  };

  return (
    <div className="theme-toggle-wrapper" style={{ position: "relative" }}>
      <button
        type="button"
        className="theme-toggle-btn"
        aria-label={isDark ? "切換到淺色模式" : "切換到深色模式"}
        aria-pressed={isDark}
        onClick={toggleDark}
        style={{
          position: "relative",
          width: "44px",
          height: "24px",
          borderRadius: "9999px",
          border: "none",
          background: isDark
            ? "linear-gradient(135deg, var(--color-accent), var(--color-accent-hover))"
            : "var(--color-border-default)",
          cursor: "pointer",
          transition: "background 300ms var(--ease-smooth), box-shadow 300ms var(--ease-smooth)",
          padding: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          paddingInline: "3px",
          boxShadow: isDark
            ? "0 0 16px rgba(34,211,238,0.13), inset 0 2px 4px rgba(0,0,0,0.2)"
            : "inset 0 2px 4px rgba(0,0,0,0.1)",
        }}
      >
        <span
          className="theme-toggle-thumb"
          style={{
            width: "20px",
            height: "20px",
            borderRadius: "50%",
            background: isDark ? "var(--color-bg-primary)" : "white",
            boxShadow: "0 2px 6px rgba(0,0,0,0.25), 0 0 0 1px rgba(0,0,0,0.08)",
            transform: isDark ? "translateX(calc(100% - 4px))" : "translateX(0)",
            transition: "transform 300ms cubic-bezier(0.34, 1.56, 0.64, 1), background 200ms var(--ease-smooth), box-shadow 200ms var(--ease-smooth)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: "12px",
            lineHeight: 1,
            willChange: "transform",
          }}
          aria-hidden="true"
        >
          {isDark ? "🌙" : "☀️"}
        </span>
        <style jsx>{`
          .theme-toggle-btn:focus-visible {
            outline: none;
            box-shadow: 0 0 0 3px var(--color-accent-soft);
          }
          .theme-toggle-btn:hover {
            box-shadow: 0 0 20px var(--color-accent-soft);
          }
          .theme-toggle-btn:active .theme-toggle-thumb {
            transform: ${isDark ? "translateX(calc(100% - 4px)) scale(0.9)" : "translateX(0) scale(0.9)"};
          }
        `}</style>
      </button>
    </div>
  );
}