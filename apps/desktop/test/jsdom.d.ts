// Bổ sung type tối thiểu cho jsdom (gói không đi kèm .d.ts); chỉ khai báo bề mặt css-contract.ts dùng.
// Phần DOM (Window/CSSStyleRule/CSSRuleList/…) lấy từ lib.dom của TypeScript, không cần khai báo lại.
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string, options?: { virtualConsole?: VirtualConsole })
    window: Window
  }
  export class VirtualConsole {}
}
