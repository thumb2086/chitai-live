/**
 * 共用剪貼簿 helper（src/lib/clipboard.ts）單元測試。
 *
 * 不打網路、不開瀏覽器：用假的 navigator / document 驗證
 *   - navigator.clipboard.writeText 成功時直接回傳 true，不動用後備。
 *   - writeText 被拒／不存在／同步丟錯時，退回 document.execCommand("copy")
 *     並正確建立、選取、移除暫存 textarea。
 *   - 全部失敗時回傳 false（不丟例外），呼叫端才能據此決定是否顯示「已複製」。
 *
 * 用法：node_modules\.bin\jiti.cmd scripts\test-clipboard.ts
 */
import "./_boot";
import { copyText, COPY_FAILED_MESSAGE } from "@/lib/clipboard";

let failures = 0;
let total = 0;
function check(name: string, ok: boolean, detail = "") {
  total++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail : ""}`);
  if (!ok) failures++;
}

const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

function setGlobal(name: string, value: unknown) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function restoreGlobals() {
  if (savedNavigator) Object.defineProperty(globalThis, "navigator", savedNavigator);
  else delete (globalThis as any).navigator;
  if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
  else delete (globalThis as any).document;
}

type FakeElement = {
  tagName: string;
  value: string;
  style: Record<string, string>;
  attrs: Record<string, string>;
  focused: number;
  selected: number;
  selection: [number, number] | null;
  setAttribute(k: string, v: string): void;
  focus(): void;
  select(): void;
  setSelectionRange(a: number, b: number): void;
  remove(): void;
};

function installDom(opts: { execResult?: boolean; execThrows?: boolean }) {
  const log = {
    created: [] as FakeElement[],
    appended: [] as FakeElement[],
    removed: [] as FakeElement[],
    execCalls: [] as string[],
  };
  const previousFocus = { focused: 0, focus() { this.focused++; } };
  const fakeBody = {
    appendChild(el: FakeElement) { log.appended.push(el); return el; },
  };
  const fakeDocument = {
    body: fakeBody,
    activeElement: previousFocus,
    createElement(tag: string): FakeElement {
      const el: FakeElement = {
        tagName: tag.toUpperCase(),
        value: "",
        style: {},
        attrs: {},
        focused: 0,
        selected: 0,
        selection: null,
        setAttribute(k: string, v: string) { el.attrs[k] = v; },
        focus() { el.focused++; },
        select() { el.selected++; },
        setSelectionRange(a: number, b: number) { el.selection = [a, b]; },
        remove() { log.removed.push(el); },
      };
      log.created.push(el);
      return el;
    },
    execCommand(cmd: string) {
      log.execCalls.push(cmd);
      if (opts.execThrows) throw new Error("execCommand 失敗");
      return opts.execResult === true;
    },
  };
  setGlobal("document", fakeDocument);
  return { log, previousFocus };
}

(async () => {
  // 1) writeText 成功
  {
    let calledWith = "";
    setGlobal("navigator", { clipboard: { writeText: async (t: string) => { calledWith = t; } } });
    const { log } = installDom({ execResult: true });
    const ok = await copyText("https://example.com/a");
    check("writeText 成功 → 回傳 true", ok === true);
    check("writeText 收到完整文字", calledWith === "https://example.com/a", calledWith);
    check("writeText 成功時不動用 execCommand 後備", log.created.length === 0 && log.execCalls.length === 0);
  }

  // 2) writeText 被拒 → execCommand 後備成功
  {
    setGlobal("navigator", { clipboard: { writeText: async () => { throw new Error("NotAllowedError"); } } });
    const { log, previousFocus } = installDom({ execResult: true });
    const ok = await copyText("0xABC");
    const ta = log.created[0];
    check("writeText 被拒 → execCommand 後備成功回傳 true", ok === true);
    check("後備建立暫存 textarea", !!ta && ta.tagName === "TEXTAREA");
    check("後備 textarea 帶入完整文字", ta?.value === "0xABC", ta?.value);
    check("後備 textarea 有 focus + select + setSelectionRange(0, len)",
      ta?.focused === 1 && ta?.selected === 1 && JSON.stringify(ta?.selection) === JSON.stringify([0, 5]));
    check("後備呼叫 execCommand(\"copy\")", log.execCalls.length === 1 && log.execCalls[0] === "copy");
    check("用完移除暫存 textarea", log.removed.length === 1 && log.removed[0] === ta);
    check("沒有殘留 textarea 於 body", log.appended.length === log.removed.length);
    check("還原原本焦點", previousFocus.focused === 1);
  }

  // 3) clipboard API 不存在 → 後備
  {
    setGlobal("navigator", {});
    const { log } = installDom({ execResult: true });
    const ok = await copyText("沒有 clipboard API");
    check("navigator.clipboard 不存在 → 後備成功回傳 true", ok === true && log.execCalls.length === 1);
  }

  // 4) 兩者都失敗
  {
    setGlobal("navigator", { clipboard: { writeText: async () => { throw new Error("NotAllowedError"); } } });
    const { log } = installDom({ execResult: false });
    const ok = await copyText("失敗案例");
    check("writeText 與 execCommand 都失敗 → 回傳 false", ok === false);
    check("失敗時仍移除暫存 textarea", log.removed.length === 1);
  }

  // 5) writeText 同步丟錯 → 後備
  {
    setGlobal("navigator", { clipboard: { writeText: () => { throw new Error("同步丟錯"); } } });
    const { log } = installDom({ execResult: true });
    const ok = await copyText("同步錯誤");
    check("writeText 同步丟錯 → 仍走後備並成功", ok === true && log.execCalls.length === 1);
  }

  // 6) execCommand 丟錯
  {
    setGlobal("navigator", { clipboard: { writeText: async () => { throw new Error("NotAllowedError"); } } });
    const { log } = installDom({ execResult: true, execThrows: true });
    const ok = await copyText("execCommand 丟錯");
    check("execCommand 丟錯 → 回傳 false 且不拋出例外", ok === false);
    check("execCommand 丟錯時仍移除暫存 textarea", log.removed.length === 1);
  }

  // 7) 空字串
  {
    let called = 0;
    setGlobal("navigator", { clipboard: { writeText: async () => { called++; } } });
    const { log } = installDom({ execResult: true });
    const ok = await copyText("");
    check("空字串 → 直接回傳 false 且不碰剪貼簿", ok === false && called === 0 && log.execCalls.length === 0);
  }

  // 8) navigator 完全不存在
  {
    setGlobal("navigator", undefined);
    const { log } = installDom({ execResult: true });
    const ok = await copyText("沒有 navigator");
    check("navigator 不存在 → 後備成功回傳 true", ok === true && log.execCalls.length === 1);
  }

  // 9) document 不存在且 writeText 失敗
  {
    setGlobal("navigator", { clipboard: { writeText: async () => { throw new Error("NotAllowedError"); } } });
    setGlobal("document", undefined);
    const ok = await copyText("沒有 document");
    check("document 不存在且 writeText 失敗 → 回傳 false", ok === false);
  }

  // 10) 共用錯誤訊息
  check("COPY_FAILED_MESSAGE 為非空字串", typeof COPY_FAILED_MESSAGE === "string" && COPY_FAILED_MESSAGE.length > 0);

  restoreGlobals();
  console.log(`\n共 ${total} 項，通過 ${total - failures} 項，失敗 ${failures} 項`);
  console.log(failures === 0 ? "全部通過" : `${failures} 項失敗`);
  process.exit(failures === 0 ? 0 : 1);
})();
