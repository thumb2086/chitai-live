"use client";
import Link from "next/link";

import { useEffect, useState } from "react";
import { notFound } from "next/navigation";
import BrandMark from "@/components/BrandMark";

export default function PublicProfileClient({ username }: { username: string }) {
  type PublicProfile = { avatar?: string; name: string; connections?: { connected?: boolean }[] };
  const [user, setUser] = useState<PublicProfile | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    fetch(`https://api.zixilive.dpdns.org/api/v1/user/by-username/${encodeURIComponent(username)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("nf"))))
      .then((d) => setUser(d?.data ?? d))
      .catch(() => setMissing(true));
  }, [username]);

  if (missing) notFound();
  if (!user) {
    return (
      <main className="min-h-screen bg-[var(--ic-canvas)] px-5 py-24 text-center text-[14px] text-[var(--ic-ink-muted)]">
        載入中…
      </main>
    );
  }

  const live = (user.connections || []).some((c: { connected?: boolean }) => !!c.connected);

  return (
    <main className="min-h-screen bg-[var(--ic-canvas)] px-5 py-16">
      <div className="mx-auto max-w-2xl text-center">
        <Link href="/" className="ct-brand" style={{ justifyContent: "center" }}>
          <BrandMark size={30} wordmark />
        </Link>
      </div>
      <div className="ct-card mx-auto mt-8 max-w-2xl p-8 text-center">
        {user.avatar && (
          /* eslint-disable-next-line @next/next/no-img-element -- 靜態 export 下 next/image optimizer 不生效，刻意用原生 img */
          <img src={user.avatar} alt="" width={96} height={96} className="mx-auto h-24 w-24 rounded-full object-cover" />
        )}
        <h1 className="mt-5 text-2xl font-[750] tracking-tight text-[var(--ic-ink)]">{user.name}</h1>
        <p className="mt-1 text-[13px] text-[var(--ic-ink-muted)]">@{username}</p>
        <span className={`mt-4 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-[600] ${live ? "bg-[rgba(220,38,38,.1)] text-[var(--ic-danger,#b91c1c)]" : "bg-[var(--ic-surface-3)] text-[var(--ic-ink-muted)]"}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${live ? "bg-[var(--ic-danger,#dc2626)]" : "bg-current opacity-50"}`} />
          {live ? "直播中" : "目前未開台"}
        </span>
        <div className="mt-8 border-t border-[var(--ic-hairline)] pt-6">
          <p className="text-[13px] text-[var(--ic-ink-muted)]">來自熾台 CHITAI · 一站式直播工具</p>
          <a href="https://api.zixilive.dpdns.org/api/auth/youtube" className="ct-btn ct-btn-primary mt-4">
            用 Google 登入開始自己的直播
          </a>
        </div>
      </div>
    </main>
  );
}
