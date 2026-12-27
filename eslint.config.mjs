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
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
]);

export default eslintConfig;
