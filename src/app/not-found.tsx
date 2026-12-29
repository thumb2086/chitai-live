"use client";
// R51：404 殼層的斗內 fallback——靜態導出只在 build 當下為「已存在的創作者」
// 生成 /donate/<name> 頁；未來才連結的創作者會落在 404。
// 這裡在 404 時檢查路徑：若是 /donate/<name>，直接渲染 DonateForm（client 端
// 從 D1 查創作者），新創作者連結後立即可收斗內，不用等下次部署。
// 其餘路徑維持原本的 404 UI。
import Link from "next/link";
import { useEffect, useState } from "react";
import DonateForm from "./donate/[username]/DonateForm";

export default function NotFound() {
  const [donateName, setDonateName] = useState<string | null>(null);

  useEffect(() => {
    const m = window.location.pathname.match(/^\/donate\/([^/]+?)\/?$/);
    if (m) setDonateName(decodeURIComponent(m[1]));
  }, []);

  if (donateName !== null) {
    const cleanName = donateName.startsWith("@") ? donateName.slice(1) : donateName;
    return (
      <div data-pc-public="donate" className="pc-donate">
        <div className="pc-donate-inner">
          <DonateForm username={cleanName} />
          <p className="pc-donate-foot">熾台 · 資料技術支援</p>
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        padding: 24,
        textAlign: "center",
      }}
    >
      <div style={{ maxWidth: 420 }}>
        <div
          style={{
            fontSize: 56,
            fontWeight: 800,
            letterSpacing: "-0.03em",
            color: "#059669",
            lineHeight: 1,
          }}
        >
          404
        </div>
        <h1 style={{ margin: "14px 0 8px", fontSize: 22, fontWeight: 700, color: "#0f172a" }}>
          找不到這個頁面
        </h1>
        <p style={{ margin: "0 0 22px", fontSize: 14, lineHeight: 1.65, color: "#64748b" }}>
          網址可能打錯了，或這個頁面已經不存在。
        </p>
        <Link
          href="/dashboard"
          className="ct-btn ct-btn-primary"
          style={{ display: "inline-flex", textDecoration: "none" }}
         prefetch={false}>
          回控制中心
        </Link>
      </div>
    </div>
  );
}
