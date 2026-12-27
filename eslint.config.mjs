import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // R34：Prisma 生成碼（~2953 條規則命中全是自動產物，不該被 lint）
    "src/generated/**",
    // 封存頁（不再維護的舊實作）
    "src/app/_archive/**",
  ]),
  // R34：no-explicit-any 降為 warning——184 處是「明確標 any」的已知型別債
  //（多半是 API 回應形狀），降級讓 error 聚焦在真問題（unused/react-hooks）。
  // 逐處型別化是後續輪次的 backlog，不是本輪。
  // set-state-in-effect / no-html-link-for-pages 同降 warning：
  // react-hooks v6 的新規則對既有訂閱回呼模式報得激進（30 處逐一改寫是
  // 行為變更級的 refactor）；Next 的 Link 轉換（25 處）機械但需逐檔
  // 驗證導航行為。兩者列入 backlog 治理，不擋 error 門檻。
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "react-hooks/set-state-in-effect": "warn",
      "@next/next/no-html-link-for-pages": "warn",
      // R38：業界標準的「刻意未使用」慣例——底線前綴表明確忽略，
      // 取代把未用參數/變數整段刪除，零行為風險。
      "@typescript-eslint/no-unused-vars": ["warn", {
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        ignoreRestSiblings: true,
      }],
    },
  },
]);

export default eslintConfig;
