import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 靜態導出 - 部署到 Cloudflare Pages，不需要 OpenNext
  output: 'export',
  
  // 靜態導出需要關閉圖片優化
  images: {
    unoptimized: true,
  },
  
  // Turbopack 根目錄：chitai-live 自己就是 repo 根（此目錄有 .git）。
  // 原本往上一層兩層指到 misc/，Turbopack 會把整個 misc 當工作區。
  turbopack: {
    root: __dirname,
  },
  
  // 可選：處理尾部斜線
  // trailingSlash: true,
};

export default nextConfig;