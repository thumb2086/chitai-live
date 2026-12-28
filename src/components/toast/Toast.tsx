"use client";

import { useState, useCallback, createContext, useContext } from "react";
import { CheckCircle2, Info, XCircle, X } from "lucide-react";

type ToastType = "success" | "error" | "info";

interface ToastItem {
  id: number;
  type: ToastType;
  message: string;
}

interface ToastCtx {
  show: (message: string, type?: ToastType) => void;
}

const Ctx = createContext<ToastCtx>({ show: () => {} });
export const useToast = () => useContext(Ctx);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  let nextId = 0;

  const show = useCallback((message: string, type: ToastType = "success") => {
    const id = ++nextId;
    setItems(prev => [...prev, { id, type, message }]);
    setTimeout(() => setItems(prev => prev.filter(i => i.id !== id)), 3500);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 刻意掛載一次／靜態依賴，避免重複抓資料或重算（既有行為）
  }, []);

  const remove = (id: number) => setItems(prev => prev.filter(i => i.id !== id));

  // 方向 C 語意色：成功＝翡翠、錯誤＝紅、資訊＝中性（不借用其他產品的主燈色）
  const iconMap = { success: CheckCircle2, error: XCircle, info: Info };
  const colorMap = {
    success: "border-[#a7f3d0] bg-[#e8f8f1] text-[#065f46]",
    error: "border-[#fecdd3] bg-[#fff1f2] text-[#be123c]",
    info: "border-[#e3e6ec] bg-white text-[#14161d]",
  };

  return (
    <Ctx.Provider value={{ show }}>
      {children}
      <div style={{ position: "fixed", top: "16px", right: "16px", zIndex: 9999, display: "flex", flexDirection: "column", gap: "8px", pointerEvents: "none" }}>
        {items.map(item => {
          const Icon = iconMap[item.type];
          return (
            <div key={item.id} style={{
              display: "flex", alignItems: "center", gap: "8px", padding: "12px 16px",
              borderRadius: "10px", border: "1px solid", boxShadow: "0 8px 24px rgba(20,22,29,0.08)",
              pointerEvents: "auto", animation: "slideIn 0.3s ease",
              minWidth: "min(280px, calc(100vw - 32px))", maxWidth: "min(420px, calc(100vw - 32px))",
              boxSizing: "border-box",
            }} className={colorMap[item.type]}>
              <Icon className="h-5 w-5 flex-shrink-0" />
              <span className="flex-1 text-[14px] font-[500]">{item.message}</span>
              <button onClick={() => remove(item.id)} className="flex-shrink-0 rounded p-0.5 opacity-60 hover:opacity-100">
                <X className="h-4 w-4" />
              </button>
            </div>
          );
        })}
      </div>
      <style>{`@keyframes slideIn{from{transform:translateX(100%);opacity:0}to{transform:translateX(0);opacity:1}}`}</style>
    </Ctx.Provider>
  );
}
