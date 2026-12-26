import { API_BASE } from "@/lib/api";
import DonateForm from "./DonateForm";

export async function generateStaticParams() {
  // R23：Neon 退役——公開創作者清單改由 chitai API（D1）供應。
  // build 期打不到 API 就直接失敗（fail hard）：靜默回空清單會讓
  // 所有斗內頁從站上消失，那是更難查的壞法。
  const res = await fetch(`${API_BASE}/donations/public-creators`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(
      `無法取得公開創作者清單（public-creators HTTP ${res.status}）：請先部署 API Worker 再 build。`,
    );
  }
  const json = (await res.json()) as { success: boolean; data?: { creators?: string[] } };
  const creators = json?.data?.creators ?? [];
  if (!creators.length) {
    throw new Error("公開創作者清單為空：靜態導出至少需要一位有 username 的使用者。");
  }
  return creators.map((username) => ({ username }));
}

export default async function PublicDonatePage({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const decoded = decodeURIComponent(username);
  const cleanName = decoded.startsWith("@") ? decoded.slice(1) : decoded;
  // R23：頁面本體只是靜態殼。創作者名稱/頭像、進度條、總實收、
  // 近期贊助全部由 DonateForm 在 client 端 fetch chitai API
  // （donations/public-summary，D1 聚合）——build 不連任何資料庫。
  return (
    <div data-pc-public="donate" className="pc-donate">
      <div className="pc-donate-inner">
        <DonateForm username={cleanName} />

        <p className="pc-donate-foot">
          由 熾台 提供技術支援
        </p>
      </div>
    </div>
  );
}
