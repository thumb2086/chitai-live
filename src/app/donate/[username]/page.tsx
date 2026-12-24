import { query, queryOne } from "@/lib/db-http";
import { notFound } from "next/navigation";
import DonateForm from "./DonateForm";

export async function generateStaticParams() {
  // Pre-render donation pages for all users with publicPage=true
  const users = await query<{ username: string }>(
    'SELECT "username" FROM "User" WHERE "publicPage" = true'
  );
  return users.map(u => ({ username: u.username }));
}

export default async function PublicDonatePage({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const decoded = decodeURIComponent(username);
  const cleanName = decoded.startsWith("@") ? decoded.slice(1) : decoded;
  const user = await queryOne<{ id: string; username: string; name: string; avatar: string; publicPage: boolean; zixiWallet: string }>(
    'SELECT "id", "username", "name", "avatar", "publicPage", "zixiWallet" FROM "User" WHERE "username" = $1 LIMIT 1',
    [cleanName],
  );
  if (!user || !user.publicPage) return notFound();

  const goals = await query<{ id: string; title: string; current: number; goal: number }>(
    'SELECT "id", "title", "current", "goal" FROM "DonationGoal" WHERE "userId" = $1 ORDER BY "sortOrder" ASC',
    [user.id],
  );
  const totalReceived = goals.reduce((s: number, g: { current: number }) => s + g.current, 0);
  const hasZixi = user.zixiWallet && user.zixiWallet.startsWith("0x");
  const zixiWallet = user.zixiWallet || "";

  const recentDonations = await query<{ donorName: string; donorAddress: string; amount: number; token: string; message: string }>(
    'SELECT "donorName", "donorAddress", "amount", "token", "message" FROM "ZixiDonation" WHERE "userId" = $1 AND "status" = \'confirmed\' ORDER BY "createdAt" DESC LIMIT 10',
    [user.id],
  );

  const recentJson = JSON.stringify(recentDonations.map(d => ({
    name: d.donorName || d.donorAddress?.slice(0,6)+"..."+d.donorAddress?.slice(-4) || "匿名",
    amount: d.amount,
    token: d.token,
    msg: d.message,
  })));

  return (
    <div data-pc-public="donate" className="pc-donate">
      <div className="pc-donate-inner">
        <div className="pc-donate-head">
          <div className="pc-donate-avatar">
            {user.avatar ? <img src={user.avatar} alt="" /> : user.name.charAt(0)}
          </div>
          <h1 className="pc-donate-title">贊助 {user.name}</h1>
          <p className="pc-donate-sub">使用 ZIXI 生態系代幣贊助</p>
        </div>

        {hasZixi ? (
          <DonateForm username={cleanName} zixiWallet={zixiWallet} goals={goals.map(g => ({ title: g.title, current: g.current, goal: g.goal }))} totalReceived={totalReceived} recentDonations={recentJson} />
        ) : (
          <p className="pc-donate-empty">此創作者尚未開通贊助功能</p>
        )}

        <p className="pc-donate-foot">
          由 熾台 提供技術支援
        </p>
      </div>
    </div>
  );
}
