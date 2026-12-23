/**
 * arya-voice — Content Script
 *
 * سه قطعه‌ی مستقل:
 *   link : یک پورت مستقیم به موتور (offscreen). Alt+L همین‌جا گرفته می‌شود و
 *          بدون عبور از سرویس‌ورکر مستقیماً به موتور می‌رود.
 *   pen  : نویسنده‌ی تفاضلی. فقط «دمِ» متغیر متن موقت را عوض می‌کند و هرگز
 *          به متنی که مال خودش نیست دست نمی‌زند.
 *   hud  : نشانگر بالای صفحه در Shadow DOM بسته (CSS سایت رویش اثر ندارد).
 *
 * مالکیت فریم بدون رأی‌گیری: فریمی که کلید در آن زده شده، همان نویسنده است.
 *
 * امنیت: فقط کلید واقعی کاربر (isTrusted) پذیرفته می‌شود. بدون این شرط هر
 * صفحه‌ای می‌توانست با یک KeyboardEvent ساختگی میکروفون را روشن کند.
 */

(() => {
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  if (globalThis.__aryaVoice?.alive?.()) return;
  globalThis.__aryaVoice = { alive };

  const TOP = window === window.top;
  const PORT_NAME = "arya-voice";

  /**
   * وضعیت جلسه از دید این فریم
   *   want: کاربر در این فریم تایپ صوتی را خواسته (از لحظه‌ی کلید تا توقف)؛
   *         اگر موتور وسط کار عوض شود، با همین پرچم خودکار ادامه می‌دهیم.
   *   closing: کاربر پایان داده و فقط منتظر آخرین کلمه‌ها هستیم.
   */
  const S = { on: false, role: null, want: false, closing: false, t0: 0, wrote: false };
  let closeTimer = 0;
  let lastToggleAt = -1e9;
  let lastKeyAt = -1e9;
  let noReplyTimer = 0;

  /* ================================================================ */
  /* شکل‌دهی متن فارسی (نشانه‌گذاری گفتاری)                             */
  /* ================================================================ */

  const SPOKEN = [
    ["نقطه ویرگول", "؛"], ["نقطه کاما", "؛"],
    ["علامت سوال", "؟"], ["علامت سؤال", "؟"], ["علامت پرسش", "؟"],
    ["علامت تعجب", "!"], ["علامت تعجّب", "!"],
    ["دو نقطه", ":"],
    ["برو خط بعد", "\n"], ["پاراگراف جدید", "\n"], ["خط جدید", "\n"],
    ["خط بعدی", "\n"], ["خط بعد", "\n"], ["سطر بعد", "\n"],
    ["پرانتز باز", "("], ["پرانتز بسته", ")"],
    ["گیومه باز", "«"], ["گیومه بسته", "»"],
    ["نقطه", "."], ["ویرگول", "،"], ["کاما", "،"]
  ].map(([phrase, sym]) => [phrase.split(" "), sym])
   .sort((a, b) => b[0].length - a[0].length);   // بلندترین عبارت اول

  // «نقطه» قبل از این کلمه‌ها نشانه نیست، بخشی از یک ترکیب است (نقطه‌نظر، نقطه‌ضعف…)
  const DOT_COMPOUNDS = new Set([
    "نظر", "نظرات", "ضعف", "قوت", "شروع", "پایان", "عطف", "مقابل",
    "جوش", "ذوب", "چین", "تلاقی", "اوج", "کور", "مرکزی", "به", "ای", "گذاری"
  ]);
  const PUNCT_WORD = /^[.،؛:!؟?,]+$/;

  function spokenAt(words, i) {
    for (const [phrase, sym] of SPOKEN) {
      if (i + phrase.length > words.length) continue;
      let hit = true;
      for (let k = 0; k < phrase.length; k++) {
        if (words[i + k] !== phrase[k]) { hit = false; break; }
      }
      if (!hit) continue;
      if (phrase[phrase.length - 1] === "نقطه" && DOT_COMPOUNDS.has(words[i + phrase.length])) continue;
      return { sym, len: phrase.length };
    }
    return null;
  }

  const OPENERS = /[\n(«]$/;

  /**
   * درست‌نویسی خودکار فارسی (محافظه‌کارانه؛ فقط الگوهای بی‌ابهام):
   *   ي/ك عربی → ی/ک ،  «می خواهم» → «می‌خواهم» ،  «کتاب ها» → «کتاب‌ها» ،
   *   «بزرگ ترین» → «بزرگ‌ترین» ،  «رفته ام» / «خانه ای» → «رفته‌ام» / «خانه‌ای» ،
   *   «جلسه ی» → «جلسه‌ی» ،  «بی نهایت» → «بی‌نهایت» ،  و در پایان جمله: «آیا … » → «آیا …؟»
   */
  // فقط حروف فارسی (آ تا ی)؛ نشانه‌هایی مثل ؟ و ، و ؛ داخل این بازه نیستند
  const END = "(?=$|[\\s.،؛:!؟)»])";
  const RE_MI = /(^|[\s(«])(ن?می) +(?=[آ-ی])/g;
  const RE_BI = /(^|[\s(«])(بی) +(?=[آ-ی]{2})/g;
  const RE_SUFFIX = new RegExp("(?<=[آ-ی]) +(ها|های|هایی|هایم|هایت|هایش|هایمان|هایتان|هایشان|ترین)" + END, "g");
  // شناسه‌ی فعل یا «ی» نکره بعد از کلمه‌ای که به «ه» ختم می‌شود (رفته‌ام، خانه‌ای)
  const RE_EH = new RegExp("(^|[\\s(«])([آ-ی]+ه) +(ام|ای|ایم|اید|اند|ی)" + END, "g");
  const EH_SKIP = new Set(["که", "چه", "نه", "به"]);   // «که ای…» و «نه ای…» ترکیب نیستند
  const QUESTION_START = /^[(«]?آیا(\s|$)/;
  const QUESTION_END = /\s(یا نه|یا خیر)$/;

  function polish(text, final) {
    let out = text
      .replace(/ي/g, "ی").replace(/ك/g, "ک")
      .replace(RE_MI, "$1$2‌")
      .replace(RE_BI, "$1$2‌")
      .replace(RE_SUFFIX, "‌$1")
      .replace(RE_EH, (all, lead, word, tail) => (EH_SKIP.has(word) ? all : lead + word + "‌" + tail));
    // علامت سوالِ خودکار فقط وقتی جمله نهایی شد و فقط برای سؤال‌های بی‌ابهام
    if (final && /[آ-ی]$/.test(out) && (QUESTION_START.test(out) || QUESTION_END.test(out))) out += "؟";
    return out;
  }

  function shape(raw, final) {
    const words = raw.trim().split(/\s+/).filter(Boolean);
    let out = "";
    const glue = (sym) => {
      out = out.replace(/ +$/, "");
      // پرانتز/گیومه‌ی باز با فاصله از کلمه‌ی قبل جدا می‌شود؛ بسته و نشانه‌ها می‌چسبند
      if ((sym === "(" || sym === "«") && out && !OPENERS.test(out)) out += " ";
      out += sym;
    };
    for (let i = 0; i < words.length;) {
      const hit = spokenAt(words, i);
      if (hit) { glue(hit.sym); i += hit.len; continue; }
      if (PUNCT_WORD.test(words[i])) { glue(words[i]); i++; continue; }
      out += (out && !OPENERS.test(out) ? " " : "") + words[i];
      i++;
    }
    return polish(out, final);
  }

  const NO_SPACE_AFTER = new Set([" ", "\n", "\t", " ", "‌", "(", "«", "\"", "'", "[", "{", "/"]);
  const PUNCT_HEAD = new Set([".", "،", "؛", ":", "!", "؟", "?", ",", ")", "»", "]", "}", "\n"]);

  const spacer = (before, text) =>
    !before || NO_SPACE_AFTER.has(before) || PUNCT_HEAD.has(text[0]) ? "" : " ";

  /* ================================================================ */
  /* فیلدها                                                            */
  /* ================================================================ */

  const TEXT_INPUTS = new Set(["text", "search", "url", "tel", ""]);

  function deepActive() {
    let n = document.activeElement;
    while (n && n.shadowRoot && n.shadowRoot.activeElement) n = n.shadowRoot.activeElement;
    return n;
  }

  function isField(el) {
    return el && (el.tagName === "TEXTAREA" ||
      (el.tagName === "INPUT" && TEXT_INPUTS.has((el.getAttribute("type") || "").toLowerCase())));
  }

  function writable(el) {
    if (!el || el.disabled || el.readOnly) return false;
    return isField(el) || !!el.isContentEditable;
  }

  let lastField = null;
  let lastWarmAt = -1e9;

  /**
   * کاربر روی یک کادر متن است: موتور گفتار از همین حالا روشن و متصل شود
   * (فقط سکوت می‌شنود) تا Alt+L بدون هیچ تأخیر راه‌اندازی شروع کند.
   */
  function warmUp() {
    if (!alive() || S.want) return;
    const t = performance.now();
    if (t - lastWarmAt < 5000) return;
    lastWarmAt = t;
    preconnect();
    if (port) { try { port.postMessage({ c: "warm" }); } catch {} }
  }

  document.addEventListener("focusin", (e) => {
    try {
      const el = e.composedPath()[0];
      if (!e.isTrusted || !writable(el)) return;
      // سراغ کادر دیگری رفت؛ آخرین کلمه‌ها نباید در کادر تازه نوشته شوند
      if (S.closing && el !== pen.el) stopNow();
      lastField = el;
      warmUp();
    } catch {}
  }, true);

  // برگشت به تب/پنجره در حالی که مکان‌نما هنوز داخل یک کادر متن است
  window.addEventListener("focus", () => {
    try { if (writable(deepActive())) warmUp(); } catch {}
  }, true);
  document.addEventListener("visibilitychange", () => {
    try {
      if (document.visibilityState === "visible" && document.hasFocus() && writable(deepActive())) warmUp();
    } catch {}
  });

  /** کاربر در یک کادر متن تایپ می‌کند → احتمالاً به‌زودی Alt+L؛ موتور گرم بماند */
  function maybeWarm() {
    if (performance.now() - lastWarmAt < 5000) return;
    if (writable(deepActive())) warmUp();
  }

  function pickTarget() {
    const a = deepActive();
    if (writable(a)) return a;
    return lastField && lastField.isConnected ? lastField : null;
  }

  function frameFocused() {
    try {
      if (!document.hasFocus()) return false;
      const a = document.activeElement;
      return !(a && (a.tagName === "IFRAME" || a.tagName === "FRAME"));
    } catch {
      return false;
    }
  }

  /* ================================================================ */
  /* pen — نویسنده‌ی تفاضلی                                            */
  /* ================================================================ */

  /*
   * قانون اصلی: چیزی که یک‌بار نوشته شده، هرگز دوباره نوشته نمی‌شود.
   *
   * متن موقت موتور برای هر جمله «کامل» می‌آید (سلام → سلام خوبی → …).
   * pen جای دقیق تکه‌ی خودش (ghost) را نگه می‌دارد — در input با اندیس،
   * در contentEditable با یک Range زنده — نه با مکان‌نما. پس اگر سایت
   * مکان‌نما را جابه‌جا کند یا ادیتور (واتس‌اپ، تلگرام…) DOM را با تأخیر
   * به‌روز کند، همان تکه در جای خودش اصلاح می‌شود.
   * اگر تکه واقعاً گم شده باشد، فقط بخشی از جمله که هنوز نوشته نشده در
   * محل مکان‌نما اضافه می‌شود؛ هرگز کل جمله از نو.
   */

  const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("fa", { granularity: "grapheme" }) : null;
  const graphemes = (s) => (segmenter ? [...segmenter.segment(s)].length : [...s].length);
  const norm = (s) => s.replace(/\s/g, " ");

  function commonPrefix(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    return i;
  }

  /**
   * مثل commonPrefix، اما هرگز وسط یک «حرف» برش نمی‌زند. نیم‌فاصله و اعراب به
   * حرف قبل از خود می‌چسبند و مرورگر «ی‌» را یک کاراکتر حساب می‌کند؛ اگر
   * اصلاح متن از وسط آن شروع شود، انتخاب کردن دقیقِ آن ممکن نیست.
   */
  function safePrefix(a, b) {
    const p = commonPrefix(a, b);
    if (!segmenter || p === 0) return p;
    const atOrBefore = (s) => {
      if (p >= s.length) return s.length;
      let last = 0;
      for (const { index } of segmenter.segment(s)) {
        if (index > p) break;
        last = index;
      }
      return last;
    };
    return Math.min(atOrBefore(a), atOrBefore(b));
  }

  function focusIfNeeded(el) {
    if (deepActive() !== el) { try { el.focus({ preventScroll: true }); } catch {} }
  }

  function selectionFor(el) {
    const root = el.getRootNode();
    return (root && typeof root.getSelection === "function" ? root.getSelection() : null) || document.getSelection();
  }

  /** کاراکتر درست قبل از مکان‌نما (برای تصمیم درباره‌ی فاصله) */
  function charBefore(el) {
    if (isField(el)) {
      const at = el.selectionStart ?? el.value.length;
      return el.value.charAt(at - 1);
    }
    const sel = selectionFor(el);
    if (!sel || !sel.rangeCount) return "";
    const node = sel.focusNode;
    const off = sel.focusOffset;
    if (!node || off === 0) return "";
    if (node.nodeType === Node.TEXT_NODE) return node.data.charAt(off - 1);
    const prev = node.childNodes[off - 1];
    if (!prev) return "";
    if (prev.nodeName === "BR") return "\n";
    return (prev.textContent || "").slice(-1);
  }

  /** همان کاری که تایپ کاربر می‌کند: انتخاب فعلی را با ins عوض کن */
  function typeOver(ins) {
    try {
      return ins ? document.execCommand("insertText", false, ins) : document.execCommand("delete");
    } catch {
      return false;
    }
  }

  /* ---------------------------- input / textarea --------------------- */

  /** بازه‌ی [from,to) را با ins عوض می‌کند و مکان‌نما را بعد از آن می‌گذارد */
  function fieldReplace(el, from, to, ins) {
    if (from === to && !ins) return;
    focusIfNeeded(el);
    try { el.setSelectionRange(from, to); } catch {}
    if (!typeOver(ins)) {
      // مسیر پشتیبان: React/Vue تغییر را از طریق رویداد input می‌بینند
      el.setRangeText(ins, from, to, "end");
      el.dispatchEvent(new InputEvent("input", {
        bubbles: true, inputType: ins ? "insertText" : "deleteContentBackward", data: ins || null
      }));
    }
  }

  function writeField(pen, el, want) {
    const v = el.value;
    const { seg, at } = pen;

    if (seg && v.substr(at, seg.length) === seg) {
      // ghost سر جایش است (حتی اگر مکان‌نما جای دیگری باشد) → فقط دمِ تغییرکرده
      const end = at + seg.length;
      const s0 = el.selectionStart, s1 = el.selectionEnd;
      const caretOurs = s0 === s1 && s1 === end;
      const p = commonPrefix(seg, want);
      fieldReplace(el, at + p, end, want.slice(p));
      if (!caretOurs && s0 != null) {
        // مکان‌نمای کاربر جای دیگری بود؛ همان‌جا برگردد
        const shift = (x) => (x >= end ? x + want.length - seg.length : Math.min(x, at + want.length));
        try { el.setSelectionRange(shift(s0), shift(s1)); } catch {}
      }
      pen.seg = want;
      return;
    }

    const from = el.selectionStart ?? v.length;
    const to = el.selectionEnd ?? from;
    fieldReplace(el, from, to, want);
    pen.at = from;
    pen.seg = want;
  }

  /* ---------------------------- contentEditable ---------------------- */

  /** Range دقیقِ ghost را پیدا می‌کند؛ اول Range زنده، بعد پشت مکان‌نما */
  function locateGhost(pen, sel) {
    const seg = norm(pen.seg);
    if (pen.range && norm(pen.range.toString()) === seg) return pen.range;

    if (!sel.rangeCount || !sel.isCollapsed) return null;
    const node = sel.focusNode;
    const off = sel.focusOffset;
    if (node && node.nodeType === Node.TEXT_NODE && off >= seg.length &&
        norm(node.data.slice(off - seg.length, off)) === seg) {
      const r = document.createRange();
      r.setStart(node, off - seg.length);
      r.setEnd(node, off);
      return r;
    }
    // متن بین چند نود پخش شده: انتخاب را عقب ببر و مقایسه کن
    const saved = sel.getRangeAt(0).cloneRange();
    for (let i = graphemes(pen.seg); i > 0; i--) sel.modify("extend", "backward", "character");
    const found = norm(sel.toString()) === seg ? sel.getRangeAt(0).cloneRange() : null;
    sel.removeAllRanges();
    sel.addRange(saved);
    return found;
  }

  /** انتهای range را انتخاب می‌کند به طول tail؛ اگر دقیقاً همان متن نبود false */
  function selectTail(sel, r, tail) {
    const node = r.endContainer;
    if (node.nodeType === Node.TEXT_NODE && r.startContainer === node && r.endOffset - tail.length >= r.startOffset) {
      sel.setBaseAndExtent(node, r.endOffset - tail.length, node, r.endOffset);
    } else {
      sel.collapse(node, r.endOffset);
      for (let i = graphemes(tail); i > 0; i--) sel.modify("extend", "backward", "character");
    }
    return norm(sel.toString()) === norm(tail);
  }

  function insertManually(el, sel, ins) {
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    if (ins) {
      const t = document.createTextNode(ins);
      range.insertNode(t);
      range.setStartAfter(t);
    }
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ins || null }));
  }

  /** بعد از درج: Range زنده‌ی ghost جدید (اگر ادیتور هنوز DOM را نساخته، null) */
  function trackGhost(sel, start, want) {
    if (!want || !sel.rangeCount || !sel.isCollapsed) return null;
    const node = sel.focusNode;
    const off = sel.focusOffset;
    const r = document.createRange();
    try {
      if (start) r.setStart(start.node, start.offset);
      else if (node.nodeType === Node.TEXT_NODE && off >= want.length) r.setStart(node, off - want.length);
      else return null;
      r.setEnd(node, off);
    } catch {
      return null;
    }
    return norm(r.toString()) === norm(want) ? r : null;
  }

  /** اگر ghost هنوز روی صفحه دیده نمی‌شود و patient باشد، "wait" برمی‌گرداند */
  function writeEditable(pen, el, want, patient) {
    focusIfNeeded(el);
    const sel = selectionFor(el);
    if (!sel) return;

    const ghost = pen.seg ? locateGhost(pen, sel) : null;
    if (pen.seg && !ghost && patient) return "wait";
    if (ghost) {
      const userRange = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
      const caretOurs = !userRange || (userRange.collapsed &&
        userRange.endContainer === ghost.endContainer && userRange.endOffset === ghost.endOffset);
      const start = { node: ghost.startContainer, offset: ghost.startOffset };
      const p = safePrefix(pen.seg, want);
      const tail = pen.seg.slice(p);
      const ins = want.slice(p);

      if (tail || ins) {
        if (!selectTail(sel, ghost, tail)) {
          if (patient) {
            if (userRange) { sel.removeAllRanges(); sel.addRange(userRange); }
            return "wait";
          }
          continueAtCaret(pen, el, sel, want, userRange);
          return;
        }
        if (!typeOver(ins)) insertManually(el, sel, ins);
      }
      pen.range = trackGhost(sel, start, want);
      pen.seg = want;
      if (!caretOurs && userRange) { sel.removeAllRanges(); sel.addRange(userRange); }
      return;
    }

    if (pen.seg) { continueAtCaret(pen, el, sel, want, null); return; }

    if (!sel.rangeCount) return;
    if (!typeOver(want)) insertManually(el, sel, want);
    pen.range = trackGhost(sel, null, want);
    pen.seg = want;
  }

  /**
   * ghost پیدا نشد: آن را همان‌طور که هست رها کن و فقط ادامه‌ی جمله
   * (بخشی که هنوز روی صفحه نیست) را در محل مکان‌نما بنویس.
   */
  function continueAtCaret(pen, el, sel, want, userRange) {
    const p = safePrefix(pen.seg, want);
    pen.lose(p);
    if (userRange) { sel.removeAllRanges(); sel.addRange(userRange); }
    const rest = want.slice(p);
    if (!rest || !sel.rangeCount) return;
    if (!typeOver(rest)) insertManually(el, sel, rest);
    pen.range = trackGhost(sel, null, rest);
    pen.seg = rest;
  }

  const pen = {
    el: null,
    full: "",     // کل متن جمله‌ی فعلی (با فاصله‌ی ابتدایی) آن‌طور که آخرین بار خواستیم
    base: 0,      // چند کاراکتر اول full جای دیگری روی صفحه مانده و دیگر مال ما نیست
    seg: "",      // full.slice(base): تکه‌ای که الان روی صفحه مال ماست
    at: 0,        // input/textarea: اندیس شروع seg
    range: null,  // contentEditable: Range زنده روی seg
    before: "",   // کاراکتر قبل از جمله (هنگام شروع جمله ثبت می‌شود)
    queue: [],    // نوشتن‌های منتظر (فقط وقتی ادیتور هنوز DOM را به‌روز نکرده)
    timer: 0,
    tries: 0,

    reset() { this.full = ""; this.base = 0; this.seg = ""; this.range = null; },
    bind(el) { this.el = el; this.reset(); },
    release() { this.drain(); this.el = null; this.reset(); },
    /** متن موقت فعلی همان‌طور که هست می‌ماند و دیگر مال ما نیست */
    settle() { this.drain(); this.reset(); },

    /**
     * ادیتورهایی مثل واتس‌اپ/تلگرام متن را یک لحظه بعد روی صفحه می‌گذارند.
     * اگر تکه‌ی قبلی هنوز دیده نمی‌شود، چند میلی‌ثانیه صبر می‌کنیم و فقط
     * آخرین نسخه‌ی متن را می‌نویسیم؛ به‌جای حدس زدن و خراب کردن متن.
     */
    write(raw, final) {
      this.queue.push({ raw, final });
      if (!this.timer) this.flush();
    },

    flush() {
      this.timer = 0;
      while (this.queue.length) {
        while (this.queue.length > 1 && !this.queue[0].final) this.queue.shift();  // فقط آخرین متن موقت مهم است
        const job = this.queue[0];
        let res;
        try { res = this.apply(job.raw, job.final, this.tries < 8); } catch { res = null; }
        if (res === "wait") {
          this.tries++;
          this.timer = setTimeout(() => this.flush(), 15);
          return;
        }
        this.tries = 0;
        this.queue.shift();
      }
    },

    /** هرچه در صف مانده همین حالا نوشته شود (قبل از توقف یا تعویض فیلد) */
    drain() {
      if (!this.timer && !this.queue.length) return;
      clearTimeout(this.timer);
      this.timer = 0;
      this.tries = 99;
      this.flush();
      this.tries = 0;
    },

    target() {
      const a = deepActive();
      if (writable(a) && a !== this.el) this.bind(a);       // کاربر وسط جلسه فیلد را عوض کرد
      if (this.el && !this.el.isConnected) this.bind(pickTarget());
      return this.el;
    },

    apply(raw, final, patient) {
      const el = this.target();
      if (!el) {
        hud.text("ابتدا روی یک کادر متنی کلیک کنید", true);
        return;
      }
      let text = raw ? shape(raw, final) : "";
      if (el.tagName === "INPUT") text = text.replace(/\n+/g, " ");

      if (!this.full) { try { this.before = charBefore(el); } catch { this.before = ""; } }
      const full = text ? spacer(this.before, text) + text : "";

      try {
        if (isField(el)) {
          if (this.seg && el.value.substr(this.at, this.seg.length) !== this.seg) {
            this.lose(commonPrefix(this.seg, full.slice(this.base)));
          }
          writeField(this, el, full.slice(this.base));
        } else if (writeEditable(this, el, full.slice(this.base), patient) === "wait") {
          return "wait";
        }
      } catch {
        // ادیتور عجیب یا DOM در حال تغییر: این نسخه رد می‌شود، نسخه‌ی بعدی متن جایش را می‌گیرد
      }

      this.full = full;
      if (final) this.reset();
    },

    /** ghost گم شد: بخش نوشته‌شده‌ی جمله رها می‌شود و از این به بعد فقط ادامه‌اش نوشته می‌شود */
    lose(written) {
      this.base += written;
      this.seg = "";
      this.range = null;
    },

    interim(raw) { this.write(raw, false); },
    commit(raw) { this.write(raw, true); },
    drop() { if (this.seg || this.queue.length) this.write("", true); this.drain(); }
  };

  /* ================================================================ */
  /* hud                                                               */
  /* ================================================================ */

  const hud = (() => {
    let host = null, box = null, label = null, state = null;
    let lastText = "";
    let holdUntil = 0;
    let closeTimer = 0;
    let flashTimer = 0;

    const MIC = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" fill="#fff"/><path d="M6 11a6 6 0 0 0 12 0M12 17v3.5M9 20.5h6" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round"/></svg>`;

    const CSS = `
      :host{all:initial}
      .box{position:fixed;top:16px;left:50%;transform:translate(-50%,-8px) scale(.98);opacity:0;
        display:flex;align-items:center;gap:12px;min-width:360px;max-width:min(640px,92vw);box-sizing:border-box;
        padding:8px 10px 8px 14px;border-radius:18px;direction:rtl;pointer-events:none;
        font:500 14px/1.6 Vazirmatn,"Segoe UI",Tahoma,system-ui,sans-serif;color:#f4f4f5;
        background:linear-gradient(180deg,rgba(30,27,52,.92),rgba(15,15,26,.94));
        -webkit-backdrop-filter:blur(16px) saturate(1.4);backdrop-filter:blur(16px) saturate(1.4);
        border:1px solid rgba(255,255,255,.10);
        box-shadow:0 1px 0 rgba(255,255,255,.08) inset,0 18px 40px -12px rgba(0,0,0,.55),0 4px 12px rgba(0,0,0,.25);
        transition:opacity .16s ease,transform .16s cubic-bezier(.2,.8,.2,1)}
      .box.show{opacity:1;transform:translate(-50%,0) scale(1)}

      .mark{position:relative;flex:none;width:34px;height:34px;border-radius:11px;display:grid;place-items:center;
        background:linear-gradient(135deg,#7c3aed,#4f46e5 55%,#06b6d4);box-shadow:0 4px 12px -2px rgba(79,70,229,.6)}
      .mark svg{width:20px;height:20px}
      .mark::after{content:"";position:absolute;inset:-4px;border-radius:14px;border:2px solid transparent}
      .wait .mark::after{border-top-color:#fbbf24;border-right-color:#fbbf24;animation:spin .8s linear infinite}
      .live .mark{background:linear-gradient(135deg,#f43f5e,#e11d48);box-shadow:0 4px 14px -2px rgba(225,29,72,.6)}
      .live .mark::after{border-color:rgba(244,63,94,.55);animation:ring 1.6s ease-out infinite}
      .ok .mark{background:linear-gradient(135deg,#10b981,#059669)}
      .err .mark{background:linear-gradient(135deg,#ef4444,#991b1b)}
      .err .mark::after{animation:none;border-color:transparent}


      .txt{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right}
      .muted{color:#a1a1aa}
      .err .txt{color:#fca5a5}
      .keys{flex:none;display:flex;gap:6px;align-items:center;font-size:11px;color:#a1a1aa;white-space:nowrap}
      kbd{font:600 10.5px/1 "Segoe UI",system-ui,sans-serif;color:#e4e4e7;background:rgba(255,255,255,.08);
        border:1px solid rgba(255,255,255,.12);border-bottom-width:2px;padding:3px 6px;border-radius:6px}

      @keyframes spin{to{transform:rotate(360deg)}}
      @keyframes ring{0%{transform:scale(.9);opacity:1}100%{transform:scale(1.35);opacity:0}}
      @media (prefers-reduced-motion:reduce){*,*::after{animation:none!important;transition:none!important}}
      @media (max-width:520px){.keys{display:none}.box{min-width:0;width:92vw}}`;

    function ensure() {
      if (host && host.isConnected && box) return true;
      const root = document.documentElement;
      if (!root) return false;
      try {
        // createElementNS: در صفحه‌های XML/SVG هم یک عنصر HTML واقعی ساخته شود
        const h = document.createElementNS("http://www.w3.org/1999/xhtml", "arya-voice-hud");
        h.style.cssText = "all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none";
        const shadow = h.attachShadow({ mode: "closed" });
        shadow.innerHTML = `<style>${CSS}</style>
          <div class="box" role="status" aria-live="polite">
            <div class="mark">${MIC}</div>
            <span class="txt"></span>
            <span class="keys"><kbd>Esc</kbd>لغو<kbd>Alt+L</kbd>پایان</span>
          </div>`;
        root.appendChild(h);
        host = h;
        box = shadow.querySelector(".box");
        label = shadow.querySelector(".txt");
        return true;
      } catch {
        host = box = label = null;
        return false;
      }
    }

    function setState(next) {
      state = next;
      box.classList.remove("wait", "live", "err");
      if (next) box.classList.add(next);
    }

    /** فقط انتهای متن بلند نمایش داده می‌شود؛ آخرین کلمه‌ها مهم‌ترند */
    const tail = (t) => (t.length > 80 ? "…" + t.slice(-80) : t);

    const api = {
      /**
       * صدا از همان لحظه‌ی کلید نگه داشته می‌شود، پس HUD بلافاصله «در حال
       * شنیدن» است؛ حالت «wait» فقط برای وصل شدن دوباره نشان داده می‌شود.
       */
      open(next = "live", text) {
        if (!TOP || !ensure()) return;
        clearTimeout(closeTimer);
        holdUntil = 0;
        box.className = "box";
        setState(next);
        lastText = "";
        api.text(text || (next === "live" ? "بفرمایید، در حال شنیدن…" : "لحظه‌ای صبر کنید…"), true);
        void box.offsetWidth;
        box.classList.add("show");
      },
      shown() {
        return !!(TOP && box && host && host.isConnected && box.classList.contains("show"));
      },
      wait(t) {
        if (!TOP) return;
        if (!api.shown()) { api.open("wait", t); return; }
        setState("wait");
        api.text(t, true);
      },
      live() {
        if (!box || !TOP) return;
        setState("live");
        if (!lastText || label.classList.contains("muted")) api.text("بفرمایید، در حال شنیدن…", true);
      },
      text(t, muted) {
        if (!box || !TOP || !t || t === lastText) return;
        lastText = t;
        label.textContent = tail(t);
        label.classList.toggle("muted", !!muted);
      },
      flash() {
        if (!box) return;
        box.classList.add("ok");
        clearTimeout(flashTimer);
        flashTimer = setTimeout(() => box && box.classList.remove("ok"), 280);
      },
      error(t) {
        if (!TOP) return;
        if (!box || !box.classList.contains("show")) api.open();
        if (!box) return;
        setState("err");
        lastText = "";
        api.text(t, false);
        holdUntil = Date.now() + 3500;
      },
      close() {
        if (!box) return;
        const wait = Math.max(0, holdUntil - Date.now());
        clearTimeout(closeTimer);
        closeTimer = setTimeout(() => {
          if (S.on || !box) return;
          box.classList.remove("show");
          const h = host;
          setTimeout(() => { if (h && h !== host) h.remove(); }, 180);
          host = box = label = null;
          state = null;
        }, wait);
      }
    };
    return api;
  })();

  /* ================================================================ */
  /* link — پورت مستقیم به موتور                                        */
  /* ================================================================ */

  /*
   * خوددرمانی: هر جا اتصال یا موتور گیر کند، همان کاری که کاربر با «قطع و
   * وصل کردن افزونه» می‌کرد خودکار انجام می‌شود: پورت رها می‌شود، از
   * سرویس‌ورکر خواسته می‌شود موتور را بسنجد (و اگر جواب نداد از نو بسازد)،
   * و جلسه دوباره شروع می‌شود.
   */
  const NO_REPLY_MS = 1000;                     // «on» بی‌درنگ فرستاده می‌شود؛ تا این مدت نیامد → تعمیر خودکار
  const HEAL_REPLY_MS = 4500;                   // بعد از تعمیر هم نیامد → پیام خطا
  const RECOVER_DELAYS = [0, 250, 700, 1500];   // تلاش‌های اتصال دوباره

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let port = null;
  let greeted = false;
  let queue = [];
  let retries = 0;
  let engineId = null;   // فقط پیام‌های همین موتور پذیرفته می‌شود
  let preconnectRetried = false;

  function connect() {
    greeted = false;
    engineId = null;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      port = null;
      return;
    }
    const p = port;
    p.onMessage.addListener((m) => {
      if (p !== port || !m) return;
      engineId ??= m.k;
      if (m.k !== engineId) return;
      try { onEngine(m); } catch {}
    });
    p.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (p !== port) return;
      port = null;
      const wasGreeted = greeted;
      queue = [];
      if (S.closing) {
        pen.settle();
        finish();
      } else if (S.want) {
        // موتور رفت (یا هرگز نبود) ولی کاربر هنوز می‌خواهد بنویسد → ادامه با موتور تازه
        if (S.on) {
          pen.settle();
          hud.wait("در حال اتصال دوباره… (صدا نگه داشته می‌شود)");
        }
        recover();
      } else if (S.on) {
        finish();                                     // فقط HUD را نشان می‌دادیم
      } else if (!wasGreeted && !preconnectRetried) {
        // پیش‌اتصال بی‌جواب ماند → موتور را همین حالا بالا بیاور، نه لحظه‌ی کلید
        preconnectRetried = true;
        chrome.runtime.sendMessage({ op: "boot" }).then(preconnect, () => {});
      }
    });
  }

  /** پورت فعلی را بی‌سروصدا رها کن (onDisconnect خودمان صدا زده نمی‌شود) */
  function dropPort() {
    const p = port;
    port = null;
    greeted = false;
    queue = [];
    if (p) { try { p.disconnect(); } catch {} }
  }

  function preconnect() {
    if (port || !alive()) return;
    connect();
  }

  function send(msg) {
    if (!alive()) { deadNotice(); return; }
    if (!port) connect();
    if (!port) { deadNotice(); return; }
    if (!greeted) queue.push(msg);
    try { port.postMessage(msg); } catch {}
  }

  let recovering = false;

  /** اتصال دوباره و ادامه‌ی جلسه؛ هر تلاش کمی صبورتر از قبلی */
  async function recover() {
    try { await recoverInner(); } catch { recovering = false; }
  }

  async function recoverInner() {
    if (recovering) return;
    if (retries >= RECOVER_DELAYS.length) {
      retries = 0;
      hud.error("موتور گفتار در دسترس نیست. چند ثانیه بعد دوباره Alt+L را بزنید.");
      finish();
      return;
    }
    recovering = true;
    const attempt = retries++;
    try {
      // تلاش اول فقط «بالا بیاور»؛ از تلاش دوم سلامت واقعی موتور سنجیده می‌شود
      try { await chrome.runtime.sendMessage({ op: attempt === 0 ? "boot" : "heal" }); } catch {}
      if (RECOVER_DELAYS[attempt]) await sleep(RECOVER_DELAYS[attempt]);
    } finally {
      recovering = false;
    }
    if (!alive()) { deadNotice(); return; }
    if (!S.want) return;                       // کاربر در این فاصله منصرف شد
    // هنوز چیزی نوشته نشده؟ بازپخش از همان لحظه‌ی کلید (اگر موتور همان باشد، کلمه‌ای گم نمی‌شود)
    const t = !S.wrote && S.t0 && Date.now() - S.t0 < 5000 ? S.t0 : Date.now();
    send({ c: "start", t });
    if (!S.on) awaitOn(t);
  }

  /**
   * منتظر «on» از موتور. اگر نیامد (پورت به موتوری گیرکرده وصل است یا
   * موتور مرده)، یک بار خودکار تعمیر و دوباره امتحان می‌کنیم.
   */
  function awaitOn(t) {
    clearTimeout(noReplyTimer);
    noReplyTimer = setTimeout(() => { healIfSilent(t).catch(() => {}); }, NO_REPLY_MS);
  }

  async function healIfSilent(t) {
    if (S.on || !S.want) return;
    hud.wait("در حال راه‌اندازی دوباره‌ی موتور…");
    dropPort();
    try { await chrome.runtime.sendMessage({ op: "heal" }); } catch {}
    if (S.on || !S.want) return;
    if (!alive()) { deadNotice(); return; }
    send({ c: "start", t });
    clearTimeout(noReplyTimer);
    noReplyTimer = setTimeout(() => {
      if (S.on || !S.want) return;
      hud.error("موتور گفتار پاسخ نداد. چند ثانیه بعد دوباره Alt+L را بزنید.");
      finish();
    }, HEAL_REPLY_MS);
  }

  function onEngine(m) {
    switch (m && m.e) {
      case "hi":
        greeted = true;
        queue = [];
        retries = 0;
        preconnectRetried = false;
        break;

      case "on":
        // پاسخ دیرِ شروعی که کاربر همان لحظه لغوش کرده بود → موتور هم بداند
        if (m.role === "writer" && !S.want) {
          try { port && port.postMessage({ c: "stop", flush: false }); } catch {}
          return;
        }
        clearTimeout(noReplyTimer);
        S.on = true;
        S.role = m.role;
        if (m.role === "writer") {
          if (!pen.el) pen.bind(pickTarget());
          if (!TOP) chrome.runtime.sendMessage({ op: "hud-attach" }).catch(() => {});
        }
        // HUD نویسنده همان لحظه‌ی کلید باز شده؛ «صبر کنید» فقط اگر میکروفون واقعاً هنوز باز نیست
        if (m.role === "watch" || !hud.shown()) hud.open();
        if (m.ready === false) hud.wait("در حال روشن کردن میکروفون…");
        break;

      case "live":
        if (S.on && !S.closing) hud.live();
        break;

      case "i":
        if (!S.on) return;
        if (m.s) S.wrote = true;
        if (S.role === "writer") pen.interim(m.s);
        hud.text(shape(m.s), true);
        break;

      case "f":
        if (!S.on) return;
        S.wrote = true;
        if (S.role === "writer") pen.commit(m.s);
        hud.text(shape(m.s, true), false);
        hud.flash();
        break;

      case "x":
        if (S.on && S.role === "writer") pen.drop();
        break;

      case "err":
        hud.error(m.s);
        break;

      case "net":
        // قطعی اینترنت/فیلترشکن: جلسه بسته نمی‌شود، صدا نگه داشته و بعد از وصل شدن نوشته می‌شود
        if (!S.on) return;
        if (m.on) {
          hud.wait(m.online === false
            ? "اینترنت قطع است؛ به محض وصل شدن ادامه می‌دهد…"
            : "اتصال به گوگل قطع شد؛ در حال وصل شدن دوباره…");
        } else {
          hud.live();
        }
        break;

      case "busy":
        // این موتور در حال جایگزین شدن است: بلافاصله به موتور تازه وصل شو
        if (!S.want) return;
        clearTimeout(noReplyTimer);
        dropPort();
        hud.text("در حال اتصال به موتور تازه…", true);
        setTimeout(recover, 300);
        break;

      case "end":
        // جلسه‌ی قبلیِ همین فریم برای شروعِ تازه بسته شد؛ «on» جدید همین الان می‌رسد
        if (m.why === "restart" && S.want) return;
        finish();
        break;
    }
  }

  /* ================================================================ */
  /* چرخه‌ی جلسه                                                        */
  /* ================================================================ */

  function finish() {
    clearTimeout(noReplyTimer);
    clearTimeout(closeTimer);
    S.on = false;
    S.role = null;
    S.want = false;
    S.closing = false;
    pen.release();
    hud.close();
  }

  /** توقف بی‌درنگ: متن موقت همان‌طور که روی صفحه است می‌ماند */
  function stopNow() {
    pen.settle();
    finish();
    send({ c: "stop", flush: false });
  }

  function toggle() {
    const now = performance.now();
    if (now - lastToggleAt < 150) return;    // Alt+L از دو مسیر هم‌زمان رسید
    lastToggleAt = now;
    if (!alive()) { deadNotice(); return; }

    if (S.closing) {
      // هنوز منتظر آخرین کلمه‌ها بودیم و کاربر دوباره شروع کرد → همین حالا جلسه‌ی تازه
      pen.settle();
      finish();
    } else if (S.on && S.role === "writer") {
      // میکروفون همین حالا قطع می‌شود؛ متنِ چیزهایی که گفته شده (روی اینترنت
      // کند کمی عقب‌تر است) هنوز نوشته می‌شود و موتور با «end» پایان می‌دهد
      S.closing = true;
      send({ c: "stop", drain: true });
      closeTimer = setTimeout(() => {
        if (!S.closing) return;
        if (S.wrote) hud.wait("نوشتن آخرین کلمه‌ها…");
        closeTimer = setTimeout(() => { if (S.closing) stopNow(); }, 3500);
      }, 250);
      return;
    } else if (S.want) {
      stopNow();                             // موتور هنوز جواب نداده بود
      return;
    }

    pen.bind(pickTarget());
    hud.open();                              // بازخورد در همان فریمِ کلید، بدون انتظار
    S.want = true;
    S.wrote = false;
    retries = 0;
    const t = Date.now();
    S.t0 = t;
    // «start» صریح، نه «toggle»: اگر موتور به هر دلیل فکر کند جلسه‌ی قبلی
    // هنوز باز است، فشار کلید به «توقف» تبدیل نمی‌شود (علت اصلی «کار نکردن کلید»)
    send({ c: "start", t });
    awaitOn(t);
  }

  /* ================================================================ */
  /* کلیدها و پیام‌های سرویس‌ورکر                                        */
  /* ================================================================ */

  const isToggleKey = (e) => e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyL";

  function onKey(e) {
    try { handleKey(e); } catch {}
  }

  function handleKey(e) {
    if (!e.isTrusted) return;                // کلید ساختگیِ خود صفحه
    if (!alive()) {
      // نسخه‌ی قدیمی بعد از به‌روزرسانی افزونه: کنار برو
      window.removeEventListener("keydown", onKey, true);
      if (isToggleKey(e)) setTimeout(() => { if (!e.defaultPrevented) deadNotice(); }, 0);
      return;
    }

    if (isToggleKey(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) {
        lastKeyAt = performance.now();
        toggle();
      }
      return;
    }

    if (!S.want) {         // فقط فریمی که نویسنده است (یا منتظر شروع)
      if (!e.repeat) maybeWarm();
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      pen.drop();
      finish();
      send({ c: "cancel" });
    } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      // متن همان‌طور که هست می‌ماند و رویداد Enter آزادانه به سایت می‌رسد (ارسال فرم)
      stopNow();
    }
  }

  window.addEventListener("keydown", onKey, true);

  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    try { onRuntimeMessage(m, reply); } catch {}
  });

  function onRuntimeMessage(m, reply) {
    if (!alive() || !m) return;
    if (m.op === "cmd-toggle") {
      // اگر کلید خودش به صفحه رسیده بود، این همان فشار است که از مسیر
      // chrome.commands (با تأخیر بیدار شدن سرویس‌ورکر) دوباره آمده
      if (performance.now() - lastKeyAt < 1500) { reply({ took: true }); return; }
      if (m.force || frameFocused()) {
        toggle();
        reply({ took: true });
      }
    } else if (m.op === "hud-attach" && TOP) {
      send({ c: "watch" });
    }
  }

  window.addEventListener("pagehide", () => {
    if (port) { try { port.disconnect(); } catch {} port = null; }
  });

  /* ================================================================ */

  function deadNotice() {
    try { showDeadNotice(); } catch {}
  }

  function showDeadNotice() {
    if (!TOP || !document.documentElement || document.getElementById("arya-voice-notice")) return;
    const n = document.createElementNS("http://www.w3.org/1999/xhtml", "div");
    n.id = "arya-voice-notice";
    n.style.cssText = "all:initial;position:fixed;top:24px;left:50%;transform:translateX(-50%);z-index:2147483647;direction:rtl;font:500 14px Tahoma,sans-serif;color:#fff;background:#ef4444;border-radius:8px;padding:12px 20px;box-shadow:0 10px 25px rgba(0,0,0,.4)";
    n.textContent = "افزونه به‌روزرسانی شده است. لطفاً صفحه را رفرش (F5) کنید.";
    document.documentElement.appendChild(n);
    setTimeout(() => n.remove(), 6000);
  }
})();
