/**
 * arya-voice — موتور گفتار
 *
 * این فایل سه نقش دارد و نقشش را از آدرس صفحه می‌فهمد:
 *   offscreen.html          → موتور اصلی (بدون هیچ تب)
 *   dictation.html?engine=1 → موتور پشتیبان در تب سنجاق‌شده (اگر offscreen کار نکند)
 *   dictation.html          → صفحه‌ی راه‌اندازی و گرفتن اجازه‌ی میکروفون
 *
 * چرا شروع بی‌درنگ است: میکروفون از قبل باز و آماده است (فقط محلی؛ تا
 * کلید زده نشود چیزی به جایی فرستاده نمی‌شود) و موتور با کلید روی همان
 * میکروفون باز روشن می‌شود؛ زمان باز شدن سخت‌افزار حذف می‌شود.
 *
 * مسیر متن: موتور ──پورت مستقیم──► content.js (سرویس‌ورکر در مسیر نیست)
 *
 * موتور «گرم»: تا یک دقیقه بعد از هر جلسه (و اگر کاربر همین چند دقیقه‌ی پیش
 * دیکته کرده، هر بار که سراغ یک کادر متن می‌رود) یک SpeechRecognition از قبل
 * روشن و به گوگل وصل است، ولی رله فقط «سکوت» به آن می‌دهد. با Alt+L فقط شیر
 * صدا باز می‌شود؛ زمان راه‌اندازی موتور کاملاً حذف می‌شود. کسی که دیکته نمی‌کند
 * هیچ ترافیکی به گوگل ندارد.
 *
 * حریم خصوصی: تا کاربر در صفحه‌ی راه‌اندازی موافقت نکرده، میکروفون باز
 * نمی‌شود. به‌طور پیش‌فرض میکروفون فقط هنگام دیکته (و یک دقیقه بعدش) باز است؛
 * با گزینه‌ی «میکروفون همیشه آماده» دائم باز می‌ماند تا شروع سریع‌تر شود.
 */

const SR = self.SpeechRecognition || self.webkitSpeechRecognition;
const LANG = "fa-IR";
const PORT_NAME = "arya-voice";
// اگر به هر دلیلی دو موتور هم‌زمان زنده باشند، صفحه فقط به اولی گوش می‌دهد
const ENGINE_ID = Math.random().toString(36).slice(2);

const HOST = location.pathname.endsWith("/offscreen.html") ? "offscreen"
  : new URLSearchParams(location.search).has("engine") ? "tab"
  : null;

/*
 * گزارش عیب‌یابی: آخرین ۵۰۰ رویداد (فقط در حافظه‌ی همین سند؛ جایی فرستاده
 * نمی‌شود). از پنجره‌ی افزونه با «کپی گزارش عیب‌یابی» برداشته می‌شود.
 * متنِ دیکته‌شده هرگز در گزارش نوشته نمی‌شود، فقط تعداد کلمه‌ها.
 * هیچ‌چیز در کنسول نوشته نمی‌شود؛ صفحه‌ی خطاهای کروم (chrome://extensions)
 * همیشه تمیز می‌ماند و موتور مشکلاتش را خودش و بی‌صدا درمان می‌کند.
 */
const T0 = Date.now();
const TRACE = [];
function trace(ev, data) {
  const t = ((Date.now() - T0) / 1000).toFixed(2).padStart(8);
  TRACE.push(`${t}  ${ev.padEnd(12)} ${data || ""}`);
  if (TRACE.length > 500) TRACE.splice(0, TRACE.length - 500);
}

// تور ایمنی: خطای پیش‌بینی‌نشده فقط در گزارش ثبت می‌شود، نه در صفحه‌ی خطاهای کروم
self.addEventListener("error", (e) => {
  trace("uncaught", (e && e.message) || "?");
  e.preventDefault();
});
self.addEventListener("unhandledrejection", (e) => {
  const r = e && e.reason;
  trace("unhandled", (r && (r.message || r.name)) || String(r));
  e.preventDefault();
});

/*
 * پیش‌پردازش صدا تا روی هر سیستمی (میکروفون کم‌صدا، پربلند، کارت صدای ارزان)
 * تشخیص یکسان باشد. روی هر فریم ۱۰ میلی‌ثانیه‌ای میکروفون اجرا می‌شود:
 *   - بالاگذر ۸۰ هرتز: لرزش میز، هوم برق و DC آفست حذف می‌شود
 *   - سنجش گفتار نسبت به کف نویز همان میکروفون (نه یک عدد ثابت)
 *   - تنظیم خودکار بلندی مخصوص گفتار: سطح «گفتار» (نه نویز) به ‎-20 dBFS‎ می‌رسد؛
 *     کم کردن سریع، زیاد کردن آرام، بدون پمپاژ نویز در سکوت، و یک محدودکننده‌ی
 *     نرم جلوی بریدگی. تنظیمات صدای ویندوز هرچه باشد، موتور یک سطح می‌شنود.
 */
function makeDsp() {
  const TARGET_RMS = 0.1;
  const MIN_GAIN = 0.25;
  const MAX_GAIN = 30;       // میکروفونی که در ویندوز روی ۱۰٪ مانده هم شنیده شود
  const LIMIT = 0.8;         // از اینجا به بالا فشرده‌سازی نرم
  const clamp = (g) => Math.min(MAX_GAIN, Math.max(MIN_GAIN, g));
  return {
    hpX: 0, hpY: 0, hpSr: 0, hpR: 0,
    floor: 0.003,            // کف نویز تطبیقی (RMS)
    gain: 1,
    speechPow: 0,            // میانگین توان فریم‌های گفتار
    speechSeen: 0,           // چند ثانیه گفتار تا حالا یاد گرفته شده

    isVoice(rms) { return rms > Math.max(this.floor * 3, 0.0015); },

    /** بهره‌ی یادگرفته‌شده‌ی قبلی همین میکروفون؛ 0 یعنی از صفر یاد بگیر */
    setGain(g) {
      if (g > 0) {
        this.gain = clamp(g);
        const lv = TARGET_RMS / this.gain;
        this.speechPow = lv * lv;
        this.speechSeen = 1;
      } else {
        this.gain = 1;
        this.speechPow = 0;
        this.speechSeen = 0;
      }
    },

    /** بالاگذر (روی خود x) و سنجش سطح؛ بهره را برای فریم‌های بعد تنظیم می‌کند */
    input(x, sr) {
      if (sr !== this.hpSr) { this.hpSr = sr; this.hpR = 1 - (2 * Math.PI * 80) / sr; }
      const R = this.hpR;
      let px = this.hpX, py = this.hpY, ss = 0, zero = true;
      for (let i = 0; i < x.length; i++) {
        const v0 = x[i];
        if (v0 !== 0) zero = false;
        const v = v0 - px + R * py;
        px = v0;
        py = v;
        x[i] = v;
        ss += v * v;
      }
      this.hpX = px;
      this.hpY = Math.abs(py) < 1e-12 ? 0 : py;
      const rms = x.length ? Math.sqrt(ss / x.length) : 0;
      const k = x.length / 128;            // ضرایب برای بلوک‌های ۱۲۸ نمونه‌ای تنظیم شده‌اند
      if (rms > 0) {
        // کف نویز: سریع پایین می‌آید، آهسته بالا می‌رود
        this.floor = rms < this.floor
          ? this.floor + (rms - this.floor) * (1 - Math.pow(0.95, k))
          : Math.min(this.floor * Math.pow(1.0005, k), 0.05);
      }
      const voiced = this.isVoice(rms);
      const dur = x.length / sr;
      if (voiced && rms > this.floor * 4) {
        // اوایل کار سریع یاد می‌گیرد، بعد آرام و پایدار
        const a = Math.min(1, (dur / 1.2) * (this.speechSeen < 0.5 ? 6 : 1));
        this.speechPow = this.speechPow ? this.speechPow + (rms * rms - this.speechPow) * a : rms * rms;
        this.speechSeen += dur;
      }
      if (this.speechPow > 0) {
        const want = clamp(TARGET_RMS / Math.sqrt(this.speechPow));
        // کم کردن سریع (~۵۰ms)، زیاد کردن آرام (~۴۰۰ms)
        this.gain += (want - this.gain) * (want < this.gain ? 1 - Math.pow(0.95, k) : 1 - Math.pow(0.993, k));
      }
      return { rms, voiced, zero };
    },

    /** بهره + محدودکننده‌ی نرم؛ آرایه‌ی تازه برمی‌گرداند */
    output(x) {
      let pk = 0;
      for (let i = 0; i < x.length; i++) { const a = x[i] < 0 ? -x[i] : x[i]; if (a > pk) pk = a; }
      const g = pk * this.gain > 0.98 ? Math.max(MIN_GAIN, 0.98 / pk) : this.gain;
      const y = new Float32Array(x.length);
      for (let i = 0; i < x.length; i++) {
        let v = x[i] * g;
        const a = v < 0 ? -v : v;
        if (a > LIMIT) v = (v < 0 ? -1 : 1) * (LIMIT + (1 - LIMIT) * Math.tanh((a - LIMIT) / (1 - LIMIT)));
        y[i] = v;
      }
      return y;
    }
  };
}

if (HOST) runEngine();
else runSetup();

/* ================================================================== */
/* موتور                                                                */
/* ================================================================== */

function runEngine() {
  const QUIET_MS = 20000;               // سکوت طولانی → پایان خودکار (مکث برای فکر کردن جلسه را نمی‌بندد)
  const TOGGLE_DEDUPE_MS = 250;         // Alt+L از دو مسیر (صفحه + chrome.commands)
  const FATAL = new Set(["not-allowed", "service-not-allowed", "bad-grammar", "audio-capture", "language-not-supported"]);

  /*
   * نگهبان گیر کردن. موتور گفتار کروم گاهی بی‌صدا از کار می‌افتد: استارت
   * نمی‌خورد، صدا را می‌شنود ولی متنی برنمی‌گرداند، یا متن موقت را هرگز
   * نهایی نمی‌کند. هیچ‌کدام خطا نمی‌دهند. هر ۲۵۰ میلی‌ثانیه (و با هر ضربان
   * رله‌ی صدا) سلامت سنجیده می‌شود و درمان بی‌صدا انجام می‌شود:
   *   ۱) نمونه‌ی تازه‌ی SpeechRecognition؛ رله صدای همان لحظه‌ی گیر کردن را
   *      دوباره پخش می‌کند، پس هیچ کلمه‌ای گم نمی‌شود و کاربر چیزی نمی‌فهمد
   *   ۲) میکروفون تازه (زیر رله عوض می‌شود؛ موتور گفتار حتی متوجه نمی‌شود)
   *   ۳) کل موتور (سند offscreen) از نو ساخته شود؛ جلسه خودکار ادامه می‌یابد
   */
  const AUDIO_STALL_MS = 2000;          // onaudiostart (رویدادی محلی) نیامد
  const DEAF_MS = 2500;                 // رله گفتار شنید ولی هیچ متنی نیامد (حداقل؛ با کندی شبکه بیشتر می‌شود)
  const DEAF_MAX_MS = 6000;
  const DEAF_VOICED_MS = 700;           // حداقل گفتار واقعی (نه یک سرفه) برای این حکم
  const DEAF_FALLBACK_MS = 3500;        // بدون رله: بر اساس onspeechstart
  const INTERIM_STALL_MS = 2500;        // متن موقت یخ زد و نهایی نشد
  const MUTE_GRACE_MS = 800;            // میکروفون بی‌صدا شد (خواب سیستم، قطع درایور…)
  const MIC_ZERO_MS = 800;              // میکروفون هیچ نمونه‌ای نمی‌دهد (track مرده)
  const NET_GIVEUP_MS = 30000;          // قطعی اینترنت/فیلترشکن تا این مدت: صبر و تلاش دوباره، نه خطا
  const NET_RETRY_MS = 250;             // اولین تلاش دوباره؛ هر بار دو برابر…
  const NET_RETRY_MAX_MS = 1000;        // …تا این سقف (حداکثر یک ثانیه بعد از وصل شدن، ادامه)
  const NET_CUSHION_MS = 400;           // بعد از قطعی کمی قبل‌تر بازپخش شود (تکرار احتمالی حذف می‌شود)
  const TAKEN_LIMIT = 3;                // صفحه‌ی دیگری پشت سر هم موتور گفتار کروم را گرفت…
  const TAKEN_WINDOW_MS = 10000;        // …در این بازه → به آن صفحه واگذار کن
  const RELAY_PENALTY_MS = 120000;      // رله مقصر شناخته شد: فقط موقتاً کنار گذاشته می‌شود
  const PRESS_WINDOW_MS = 6000;         // لحظه‌ی فشردن کلید تا این قدیمی باشد، بازپخش از همان لحظه است
  const GUM_TIMEOUT_MS = 6000;          // getUserMedia گاهی هرگز برنمی‌گردد
  const HEALTH_DECAY_MS = 120000;
  const PREROLL_MS = 150;               // صدای کمی قبل از کلید هم شنیده شود (هجای هم‌زمان با کلید)؛ اگر سکوت باشد فوراً رد می‌شود
  const CUSHION_MS = 150;               // حاشیه‌ی اطمینان در بازپخش (تکرار احتمالی حذف می‌شود)
  const MAX_REWIND_MS = 8000;
  const SEAM_MAX_WORDS = 4;
  const WARM_MS = 60000;                // موتور گرم بعد از آخرین فعالیت در کادر متن / پایان جلسه این‌قدر می‌ماند
  const RECENT_USE_MS = 10 * 60000;     // فقط کسی که تازگی دیکته کرده با کلیک روی کادر متن موتور گرم می‌گیرد
  const FIRST_FRAME_MS = 700;           // بعد از باز شدن میکروفون، حداکثر انتظار برای اولین فریم صدا
  const FLUSH_MS = 300;                 // صدای آخر به موتور برسد، بعد «تمام شد» گفته شود
  const DRAIN_MIN_MS = 1800;            // پایان جلسه: حداکثر انتظار برای آخرین کلمه‌ها…
  const DRAIN_MAX_MS = 3000;            // …روی شبکه‌ی کند (فیلترشکن) تا این حد
  // کروم جلسه‌ای را که چند ثانیه هیچ گفتاری نشنیده می‌بندد (no-speech)؛ موتور
  // گرم زودتر از آن تازه می‌شود تا لحظه‌ی Alt+L همیشه وقت کافی داشته باشد
  const WARM_REFRESH_MS = 5000;
  const ZERO_STRIKES_SWITCH = 2;        // میکروفون پیش‌فرض این‌قدر پشت سر هم «هیچ نمونه» داد → میکروفون بعدی

  // ورودی‌هایی که میکروفون نیستند (صدای بلندگو را ضبط می‌کنند)
  const LOOPBACK = /stereo mix|what u hear|wave ?out|loopback|mixage st|mezcla est|cable output|voicemeeter out|virtual audio/i;
  /*
   * صدای طبیعی: مدل گفتار گوگل روی صدای خام آموزش دیده و حذف نویز و تنظیم
   * خودکار بلندی، صامت‌ها و انتهای کلمه‌ها را می‌خورند. فقط حذف اکو می‌ماند
   * تا صدای بلندگو (ویدیو، موسیقی) تایپ نشود.
   */
  const AUDIO = {
    channelCount: { ideal: 1 },
    echoCancellation: { ideal: true },
    noiseSuppression: { ideal: false },
    autoGainControl: { ideal: false }
  };

  const now = () => Date.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // SpeechRecognition.start(track) از کروم ۱۳۵ به بعد؛ قبل از آن کروم track را نادیده
  // می‌گیرد و میکروفون پیش‌فرض را باز می‌کند (پس حالت گرم و رله فقط از آن نسخه به بعد)
  const CHROME = +((navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || 0);
  const TRACK_INPUT = CHROME >= 136;

  function traceReport() {
    const tr = mic.stream && mic.stream.getAudioTracks()[0];
    return [
      `arya-voice engine — host=${HOST} up=${((Date.now() - T0) / 60000).toFixed(1)}min`,
      `mic: perm=${mic.perm} track=${tr ? tr.readyState + (tr.muted ? "/muted" : "") + " " + (tr.label || "") : "none"}`,
      `relay: ready=${relay.ready} usable=${relay.usable} off=${relay.offUntil > Date.now() ? Math.round((relay.offUntil - Date.now()) / 1000) + "s" : "no"} ` +
        `gen=${relay.gen ? relay.gen.readyState : "none"} reader=${!!relay.reader} lastFrame=${relay.lastBeat ? Date.now() - relay.lastBeat + "ms ago" : "never"}`,
      `session=${!!session} source=${ear.source} warm=${ear.warmIdle} net=${ear.netDown ? "down" : "ok"} lag=${Math.round(ear.lag)}ms health=${JSON.stringify(health)}`,
      navigator.userAgent,
      "",
      ...TRACE
    ].join("\n");
  }

  let session = null;
  let lastToggleAt = 0;
  let lastUseAt = -1e12;
  let resetting = false;
  // offscreen به chrome.storage دسترسی ندارد؛ تنظیمات از سرویس‌ورکر می‌آید
  const cfg = { consent: false, alwaysReady: false };
  const health = { hard: 0, deaf: 0, at: 0 };

  /* ---------------------------- میکروفون ---------------------------- */

  const mic = {
    perm: "unknown",
    stream: null,
    pending: null,
    lastFresh: 0,
    prefer: null,       // deviceId انتخاب‌شده؛ null یعنی میکروفون پیش‌فرض سیستم
    zeroStrikes: 0,
    get label() {
      const t = this.stream && this.stream.getAudioTracks()[0];
      return (t && t.label) || "";
    },

    get blocked() { return !cfg.consent || this.perm === "denied" || this.perm === "prompt"; },

    /** الان دلیلی برای باز بودن میکروفون هست؟ */
    get wanted() { return cfg.alwaysReady || !!session || now() < warmUntil; },

    /** فقط track سالم: زنده، فعال و بی‌صدا نشده */
    get track() {
      const t = this.stream && this.stream.getAudioTracks()[0];
      return t && t.readyState === "live" && t.enabled && !t.muted ? t : null;
    },

    /**
     * میکروفون سالم تضمین می‌کند. با replace حتی track ظاهراً سالم هم با
     * یکی تازه عوض می‌شود: اول تازه گرفته می‌شود، بعد زیر رله جابه‌جا و
     * بعد قدیمی بسته می‌شود؛ پس هیچ لحظه‌ای بی‌صدا نمی‌ماند.
     */
    open(replace = false) {
      if (!replace && this.track) return Promise.resolve(true);
      if (this.blocked || !this.wanted) return Promise.resolve(false);
      if (this.pending) return this.pending;
      this.lastFresh = now();

      const audio = this.prefer ? { ...AUDIO, deviceId: { exact: this.prefer } } : AUDIO;
      const req = navigator.mediaDevices.getUserMedia({ audio }).catch((e) => {
        // میکروفون انتخاب‌شده دیگر وجود ندارد → برگرد به پیش‌فرض سیستم
        if (this.prefer && e && (e.name === "OverconstrainedError" || e.name === "NotFoundError")) {
          this.prefer = null;
          return navigator.mediaDevices.getUserMedia({ audio: AUDIO });
        }
        throw e;
      });
      const timeout = sleep(GUM_TIMEOUT_MS).then(() => null);
      this.pending = Promise.race([req, timeout])
        .then((stream) => {
          if (!stream) {
            // دیر رسید؛ رهایش کن تا دفعه‌ی بعد از نو امتحان شود
            req.then((s) => s.getTracks().forEach((t) => t.stop()), () => {});
            trace("mic", "getUserMedia timed out");
            return false;
          }
          const old = this.stream;
          this.stream = stream;
          const t = stream.getAudioTracks()[0];
          t.addEventListener("ended", () => { if (this.stream === stream) rewire("ended"); });
          t.addEventListener("mute", () => onMute(stream, t));
          relay.attach(stream);
          relay.loadGain(t.label);
          trace("mic", (old ? "replaced: " : "opened: ") + (t.label || "?"));
          // پیش‌فرض ویندوز گاهی «Stereo Mix» است (صدای بلندگو، نه صدای شما)
          if (LOOPBACK.test(t.label || "")) setTimeout(() => pickDevice("default input is a loopback device"), 0);
          if (old) {
            // اگر موتور گفتار مستقیم روی track قدیمی بود، روی track تازه برود
            if (ear.track && old.getAudioTracks().includes(ear.track)) ear.recycle({ markAt: now() - CUSHION_MS });
            old.getTracks().forEach((x) => x.stop());
          }
          return true;
        }, (e) => { trace("mic", "getUserMedia failed: " + (e && e.name)); return false; })
        .finally(() => { this.pending = null; });
      return this.pending;
    },

    close() {
      if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); trace("mic", "closed"); }
      this.stream = null;
      relay.detach();
    }
  };

  /** میکروفون عوض/قطع شد یا بی‌صدا ماند → همین حالا یکی تازه (زیر رله، بی‌وقفه) */
  let rewireTimer = 0;
  function rewire(why) {
    clearTimeout(rewireTimer);
    rewireTimer = setTimeout(() => {
      trace("rewire", why || "");
      mic.open(true);
    }, why === "devicechange" ? 300 : 0);
  }

  function onMute(stream, t) {
    setTimeout(() => {
      if (mic.stream === stream && t.muted) rewire("track muted");
    }, MUTE_GRACE_MS);
  }

  /**
   * میکروفون پیش‌فرض این سیستم به درد نمی‌خورد (هیچ نمونه‌ای نمی‌دهد یا در
   * واقع صدای بلندگوست) → خودکار میکروفون واقعی بعدی امتحان می‌شود.
   */
  async function pickDevice(why) {
    let list = [];
    try { list = await navigator.mediaDevices.enumerateDevices(); } catch {}
    const ins = list.filter((d) => d.kind === "audioinput" && d.deviceId &&
      d.deviceId !== "default" && d.deviceId !== "communications" && !LOOPBACK.test(d.label || ""));
    if (!ins.length) return;
    const cur = mic.stream && mic.stream.getAudioTracks()[0];
    const curId = cur && cur.getSettings ? cur.getSettings().deviceId : null;
    const i = ins.findIndex((d) => d.deviceId === curId);
    const next = ins[(i + 1) % ins.length];
    if (!next || next.deviceId === curId) return;
    mic.prefer = next.deviceId;
    mic.zeroStrikes = 0;
    trace("device", `${why} → ${next.label || next.deviceId}`);
    rewire("switch device");
  }

  if (navigator.mediaDevices) navigator.mediaDevices.addEventListener("devicechange", () => {
    // میکروفون تازه وصل شد (هدست…) → دوباره به انتخاب سیستم اعتماد کن
    mic.prefer = null;
    mic.zeroStrikes = 0;
    rewire("devicechange");
  });

  /* ----------------------------- رله‌ی صدا ---------------------------- */

  /**
   * میکروفون → MediaStreamTrackProcessor (فریم‌های ۱۰ میلی‌ثانیه‌ای با ساعت خود
   * میکروفون) → پیش‌پردازش → حافظه‌ی ۱۲ ثانیه‌ای → MediaStreamTrackGenerator
   * → همان track که SpeechRecognition می‌شنود.
   *
   * چرا نه AudioContext: AudioContext بدون بلندگو در ویندوز با تایمر کار
   * می‌کند و وقتی کروم تایمر دقیق ندارد (مثلاً روی باتری) تا ۳۰٪ صدا را دور
   * می‌ریزد؛ یعنی تشخیص ضعیف. این مسیر با ساعت خود میکروفون جلو می‌رود و هیچ
   * نمونه‌ای گم نمی‌شود. صدای نگه‌داشته‌شده هم یکجا (سریع‌تر از زمان واقعی)
   * فرستاده می‌شود؛ بعد از هر راه‌اندازی دوباره موتور فوراً به زنده می‌رسد.
   *
   *   mute : سکوت (موتور گرم؛ هیچ صدای واقعی قبل از Alt+L)
   *   hold : سکوت تا موتور تازه آماده شود؛ صدا در حافظه می‌ماند
   *   pass : صدای زنده. release: اول صدای نگه‌داشته‌شده از markAt یکجا، بعد زنده
   */
  const RING_MS = 12000;

  const relay = {
    gen: null,
    writer: null,
    track: null,         // track مولد؛ همان که موتور گفتار می‌شنود
    reader: null,
    readerTrack: null,
    ready: false,
    building: null,
    builtAt: 0,
    lastBeat: 0,
    backlog: 0,
    zeroSince: 0,
    mode: "mute",
    modeAt: 0,
    holdFrom: 0,
    sum: { at: 0, vi: 0, v: 0, pk: 0 },
    strikes: 0,
    suspect: false,
    offUntil: 0,         // تا این لحظه موتور گفتار مستقیم روی میکروفون کار می‌کند
    dsp: makeDsp(),
    ring: [],            // [{ t, x, sr, v }] — t: لحظه‌ی رسیدن فریم (ساعت دیواری)
    head: 0,
    ts: 0,               // مهر زمانی فریم‌های خروجی (میکروثانیه)
    beat: { ms: 0, every: 500, v: 0, vi: 0, pk: 0, z: true },
    failed: false,

    get usable() {
      return this.ready && !!this.track && this.track.readyState === "live" &&
        now() - this.lastBeat < 1500 && now() >= this.offUntil;
    },

    build() {
      if (this.building) return this.building;
      this.builtAt = now();
      this.building = (async () => {
        this.teardown();
        if (!TRACK_INPUT) throw new Error("this Chrome cannot feed a track to SpeechRecognition");
        if (typeof MediaStreamTrackGenerator !== "function" || typeof MediaStreamTrackProcessor !== "function" ||
            typeof AudioData !== "function") throw new Error("MediaStreamTrackGenerator/Processor not available");
        const gen = new MediaStreamTrackGenerator({ kind: "audio" });
        this.gen = this.track = gen;
        this.writer = gen.writable.getWriter();
        this.ready = true;
        this.failed = false;
        if (mic.stream) {
          this.attach(mic.stream);
          this.loadGain(mic.label);
        }
        trace("relay", "ready (capture-clocked, burst replay)");
        if (!session && now() < warmUntil) warm(0);
      })().catch((e) => {
        trace("relay", "unavailable: " + (e && e.message || e));
        this.teardown();
      }).finally(() => { this.building = null; });
      return this.building;
    },

    /** خواندن فریم‌های میکروفون (با عوض شدن میکروفون، فقط خواننده عوض می‌شود؛ track موتور همان می‌ماند) */
    attach(stream) {
      if (!this.ready) return;
      const track = stream && stream.getAudioTracks()[0];
      if (!track || track === this.readerTrack) return;
      let reader;
      try {
        reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 100 }).readable.getReader();
      } catch (e) {
        trace("relay", "processor failed: " + (e && e.message));
        return;
      }
      const old = this.reader;
      this.reader = reader;
      this.readerTrack = track;
      if (old) old.cancel().catch(() => {});
      (async () => {
        for (;;) {
          let r;
          try { r = await reader.read(); } catch { break; }
          if (r.done) break;
          if (this.reader !== reader) { try { r.value.close(); } catch {} break; }
          try { this.onFrame(r.value); } catch (e) { trace("relay", "frame failed: " + (e && e.message)); }
        }
      })();
    },

    detach() {
      const old = this.reader;
      this.reader = this.readerTrack = null;
      this.zeroSince = 0;
      if (old) old.cancel().catch(() => {});
    },

    onFrame(ad) {
      const n = ad.numberOfFrames;
      const sr = ad.sampleRate;
      const x = new Float32Array(n);
      try { ad.copyTo(x, { planeIndex: 0, format: "f32-planar" }); } catch { try { ad.copyTo(x, { planeIndex: 0 }); } catch {} }
      try { ad.close(); } catch {}
      if (!n || !sr) return;
      const t = now();
      this.lastBeat = t;           // «زنده است» از همان اولین فریم، نه اولین ضربان
      const st = this.dsp.input(x, sr);

      this.ring.push({ t, x, sr, v: st.voiced });
      while (this.head < this.ring.length && t - this.ring[this.head].t > RING_MS) this.head++;
      if (this.head > 400) { this.ring = this.ring.slice(this.head); this.head = 0; }

      // به موتور گفتار: زنده، یا سکوت (گرم / منتظر آماده شدن موتور تازه).
      // وقتی هیچ موتوری روشن نیست، چیزی فرستاده نمی‌شود (بی‌هزینه در بیکاری)
      if (this.mode === "pass") this.emit(x, sr, st.voiced);
      else if (ear.active) this.emit(null, sr, false, n);

      const b = this.beat;
      const ms = (n / sr) * 1000;
      b.ms += ms;
      if (st.voiced) b.vi += ms;
      if (st.rms > b.pk) b.pk = st.rms;
      if (!st.zero) b.z = false;
      if (b.ms >= b.every) {
        const d = this.dsp;
        onBeat({
          v: Math.round(b.v), vi: Math.round(b.vi), z: b.z, m: this.mode,
          b: this.mode === "hold" ? Math.max(0, t - this.holdFrom) : 0,
          pk: Math.round(b.pk * 10000) / 10000, fl: Math.round(d.floor * 10000) / 10000,
          g: Math.round(d.gain * 100) / 100, gk: d.speechSeen >= 1
        });
        b.ms = b.v = b.vi = b.pk = 0;
        b.z = true;
      }
    },

    /** یک فریم به موتور گفتار؛ x=null یعنی سکوت */
    emit(x, sr, voiced, n = x ? x.length : 0) {
      if (!this.writer || !n) return;
      const y = x ? this.dsp.output(x) : new Float32Array(n);
      if (x && voiced) this.beat.v += (n / sr) * 1000;
      try {
        const ad = new AudioData({
          format: "f32-planar", sampleRate: sr, numberOfFrames: n, numberOfChannels: 1,
          timestamp: Math.round(this.ts), data: y
        });
        this.ts += (n / sr) * 1e6;
        this.writer.write(ad).catch(() => {});
      } catch (e) {
        if (!this.failed) { this.failed = true; trace("relay", "write failed: " + (e && e.message)); }
      }
    },

    setMode(m) {
      if (m === this.mode) return;
      this.mode = m;
      this.modeAt = now();
      if (session) trace("relay", m + (m === "hold" ? " from " + (now() - this.holdFrom) + "ms ago" : ""));
    },

    /** تا موتور آماده شود سکوت؛ صدا از markAt در حافظه می‌ماند */
    hold(markAt) {
      this.holdFrom = Math.max(markAt, now() - MAX_REWIND_MS);
      this.setMode("hold");
    },

    /** موتور آماده است: صدای نگه‌داشته‌شده یکجا، بعد زنده */
    release() {
      if (this.mode !== "hold") return;
      const from = this.holdFrom;
      let i = this.head;
      while (i < this.ring.length && this.ring[i].t < from) i++;
      let sent = 0;
      for (; i < this.ring.length; i++) {
        const f = this.ring[i];
        if (session && session.closing && f.t > session.closing) break;   // بعد از کلیدِ پایان چیزی فرستاده نشود
        this.emit(f.x, f.sr, f.v);
        sent += (f.x.length / f.sr) * 1000;
      }
      this.backlog = 0;
      this.setMode(session && session.closing ? "mute" : "pass");
      if (session) trace("relay", `burst ${Math.round(sent)}ms → live`);
    },
    pass() { this.setMode("pass"); },
    mute() { this.setMode("mute"); },

    /*
     * بهره‌ی تنظیم خودکار بلندی برای هر میکروفون (با نامش) ذخیره می‌شود؛
     * دفعه‌ی بعد از همان اولین کلمه، بلندی درست است.
     */
    gainLabel: "",
    gainNow: 0,
    gainKnown: false,
    loadGain(label) {
      label = label || "";
      const changed = label !== this.gainLabel;
      this.gainLabel = label;
      chrome.runtime.sendMessage({ op: "agc-get", label }).then((o) => {
        if (this.gainLabel !== label) return;
        const g = o && o.gain;
        if (g > 0) {
          this.dsp.setGain(g);
          trace("agc", `restored gain ${g}`);
        } else if (changed) {
          this.dsp.setGain(0);   // میکروفون تازه: از صفر یاد بگیر
        }
      }, () => {});
    },
    saveGain() {
      if (!this.gainLabel || !this.gainKnown || !(this.gainNow > 0)) return;
      chrome.runtime.sendMessage({ op: "agc-set", label: this.gainLabel, gain: this.gainNow }).catch(() => {});
    },
    /** ضربان سریع فقط وقتی کسی صحبت می‌کند */
    rate(active) { this.beat.every = active ? 100 : 500; },

    teardown() {
      this.ready = false;
      const r = this.reader;
      this.reader = this.readerTrack = null;
      if (r) r.cancel().catch(() => {});
      const w = this.writer;
      this.writer = null;
      if (w) w.close().catch(() => {});
      if (this.gen) { try { this.gen.stop(); } catch {} }
      this.gen = this.track = null;
    }
  };

  function onBeat(d) {
    const t = now();
    relay.lastBeat = t;
    relay.backlog = d.b || 0;
    if (d.g) { relay.gainNow = d.g; relay.gainKnown = !!d.gk; }

    // میکروفون حتی یک نمونه هم نمی‌دهد → track مرده؛ همین حالا یکی تازه
    if (d.z) relay.zeroSince = relay.zeroSince || t;
    else relay.zeroSince = 0;
    if (relay.zeroSince && !mic.blocked && !mic.pending) {
      const zeroFor = t - relay.zeroSince;
      const cool = t - mic.lastFresh;
      if (session ? zeroFor > MIC_ZERO_MS && cool > 4000 : zeroFor > 3000 && cool > 30000) {
        relay.zeroSince = 0;
        if (++mic.zeroStrikes >= ZERO_STRIKES_SWITCH) pickDevice("microphone delivers no samples");
        else rewire("microphone delivers no samples");
      }
    } else if (!d.z) {
      mic.zeroStrikes = 0;
    }

    // نگهبان «نگه‌داشتن»: رله هرگز نباید بیش از لحظه‌ای سکوت به موتور بدهد
    if (d.m === "hold") {
      const heldFor = t - relay.modeAt;
      if (!session || !ear.viaRelay) {
        if (session) relay.pass(); else relay.mute();
      } else if ((ear.audioAt && t - ear.audioAt > 600) || heldFor > 3000) {
        trace("guard", "relay stuck in hold " + heldFor + "ms → release");
        relay.release();
      }
    }

    if (session) {
      ear.hear(d.vi || 0);   // گفتار زنده‌ی کاربر
      ear.check();
      // خلاصه‌ی هر ثانیه برای گزارش عیب‌یابی
      relay.sum.vi += d.vi || 0;
      relay.sum.v += d.v || 0;
      if ((d.pk || 0) > relay.sum.pk) relay.sum.pk = d.pk;
      if (t - relay.sum.at >= 1000) {
        trace("audio", `speech-in=${relay.sum.vi}ms to-engine=${relay.sum.v}ms peak=${relay.sum.pk} floor=${d.fl} gain=${d.g} mode=${d.m}`);
        relay.sum = { at: t, vi: 0, v: 0, pk: 0 };
      }
    }
  }

  /** نگهبان: هیچ فریمی از میکروفون نمی‌رسد → میکروفون (و خواننده‌اش) از نو */
  setInterval(() => {
    if (!relay.ready || mic.blocked || mic.pending || !mic.stream) return;
    if (now() - relay.lastBeat < 1500 || now() - mic.lastFresh < 3000) return;
    trace("relay", "no audio frames → reopen microphone");
    rewire("no audio frames");
  }, 1000);

  /* ------------------------------ گوش ------------------------------- */

  /** منبع صدای موتور گفتار، به ترتیب ترجیح */
  function trackFor(source) {
    if (!TRACK_INPUT) return null;
    if (source === "relay" && relay.usable) return relay.track;
    if (source !== "default") return mic.track;   // null → میکروفون پیش‌فرض خود موتور
    return null;
  }
  const nextSource = (s) => (s === "relay" ? "raw" : "default");

  /**
   * یک SpeechRecognition پیوسته که هر بار کروم آن را ببندد، همان لحظه
   * دوباره زنده می‌شود. هر نمونه یک «نسل» است. وقتی صدا از رله می‌آید،
   * نسل تازه از نقطه‌ی markAt به بعد را می‌شنود؛ یعنی فاصله‌ی بین دو نسل
   * (و هر گیر کردنی) هیچ صدایی را از دست نمی‌دهد.
   */
  const ear = (() => {
    let rec = null;
    let meta = null;      // سلامت نمونه‌ی فعلی
    let wanted = false;
    let source = "relay";
    let burst = [];
    let retryTimer = 0;
    let retryMark = 0;
    let pulse = 0;
    let throws = 0;
    let lag = 0;          // فاصله‌ی معمول «گفتار → متن» روی همین شبکه (میانگین متحرک)
    let taken = [];       // لحظه‌هایی که صفحه‌ی دیگری موتور گفتار کروم را گرفت
    const net = { downSince: 0, fails: 0 };

    const api = {
      gen: 0,
      res: [],          // آینه‌ی event.results نسل فعلی: { t, fin }
      get track() { return meta ? meta.track : null; },
      get viaRelay() { return !!(meta && meta.viaRelay); },
      get audioAt() { return meta ? meta.audioAt : 0; },
      get source() { return source; },
      get lag() { return lag; },
      get netDown() { return !!net.downSince; },
      get warmIdle() { return wanted && !session; },
      get active() { return wanted; },
      /** چیزی گفته شده که هنوز متن نهایی‌اش نیامده؟ */
      get pending() {
        return !!(wanted && rec && meta) && ((meta.viaRelay && relay.mode === "hold") ||
          (meta.deafFrom > 0 && meta.voiced >= 80) || api.res.some((x) => x && !x.fin));
      },
      /** «صدا تمام شد»: کروم آخرین کلمه‌ها را نهایی می‌کند و جلسه‌اش را می‌بندد */
      finish() {
        const r = rec, m = meta;
        if (!r || !m || !m.audio) return;      // هنوز راه نیفتاده؛ onaudiostart خودش صدا می‌زند
        setTimeout(() => { if (rec === r) { try { r.stop(); } catch {} } }, FLUSH_MS);
      },
      /** «حرف زد ولی متنی نیامد» بعد از این مدت؛ روی شبکه‌ی کند (فیلترشکن) صبورتر */
      get deafMs() { return Math.min(DEAF_MAX_MS, Math.max(DEAF_MS, lag * 4)); },

      /**
       * شروع جلسه. اگر موتور گرم آماده باشد همان را برمی‌دارد و فقط شیر صدا
       * (از لحظه‌ی کلید) باز می‌شود: "warm". اگر هنوز در حال اتصال باشد:
       * "warming". در غیر این صورت موتور تازه: "fresh".
       */
      run(opts) {
        source = opts.source;
        throws = 0;
        taken = [];
        net.downSince = 0;
        net.fails = 0;
        if (!pulse) pulse = setInterval(api.check, 250);
        relay.rate(true);
        const m = meta;
        if (wanted && rec && m && m.viaRelay && relay.usable &&
            (m.audio || now() - m.born < AUDIO_STALL_MS)) {
          m.markAt = opts.markAt;
          m.speechAt = m.resultAt = m.deafFrom = m.voiced = 0;
          relay.hold(opts.markAt);
          if (m.audio) relay.release();      // از لحظه‌ی کلید پخش و فوراً به زنده می‌رسد
          trace("adopt", `gen=${api.gen} ${m.audio ? "warm" : "warming"} age=${now() - m.born}ms`);
          return m.audio ? "warm" : "warming";
        }
        kill();
        wanted = true;
        spawn(opts.markAt);
        return "fresh";
      },

      /** موتور را از قبل روشن و متصل نگه دار؛ تا Alt+L فقط سکوت می‌شنود */
      warm() {
        if (wanted || !relay.usable) return;
        wanted = true;
        source = "relay";
        throws = 0;
        spawn(now());
      },

      /** موتور گرمِ بیکار را قبل از اینکه کروم به‌خاطر سکوت ببندد، تازه کن */
      refreshWarm() {
        if (!wanted || session || !rec || !meta || retryTimer) return;
        if (now() - meta.born < WARM_REFRESH_MS) return;
        kill();
        spawn(now());
      },

      halt() {
        wanted = false;
        clearInterval(pulse);
        pulse = 0;
        kill();
        relay.mute();
        relay.rate(false);
      },

      /**
       * نمونه‌ی فعلی را دور بینداز و بلافاصله یکی تازه بساز. متن معلق
       * نهایی می‌شود و رله صدا را از markAt دوباره پخش می‌کند.
       */
      recycle(opts = {}) {
        if (!wanted) return;
        if (opts.source) source = opts.source;
        const g = api.gen;
        kill();
        onCycle(g);
        spawn(opts.markAt != null ? opts.markAt : now() - CUSHION_MS);
      },

      /** اینترنت برگشت: تلاش بعدی همین حالا، نه بعد از مکث */
      kick() {
        if (!wanted || rec || !retryTimer) return;
        clearTimeout(retryTimer);
        retryTimer = 0;
        spawn(retryMark);
      },

      /** کاربر در آخرین ضربان این‌قدر (زنده) حرف زد */
      hear(voicedMs) {
        const m = meta;
        if (!m || !m.audio || !voicedMs) return;
        if (!m.deafFrom) {
          m.deafFrom = now() - voicedMs;
          m.voiced = 0;
        }
        m.voiced += voicedMs;
      },

      check() {
        const m = meta;
        if (!wanted || !rec || !m) return;
        const t = now();
        const deaf = api.deafMs;
        if (!m.audio) {
          if (t - m.born > AUDIO_STALL_MS) onStall(m.started ? "audio" : "start", m);
        } else if (
          // کاربر واقعاً حرف زد (سنجش زنده‌ی رله؛ عقب‌ماندگی بازپخش هم حساب می‌شود)…
          (relay.usable && m.deafFrom && m.voiced >= DEAF_VOICED_MS &&
            t - m.deafFrom > deaf + (m.viaRelay ? relay.backlog : 0)) ||
          // …یا خود کروم گفتار تشخیص داد، ولی هیچ متنی نیامد
          (m.speechAt > m.resultAt && t - m.speechAt > Math.max(DEAF_FALLBACK_MS, deaf))) {
          onStall("deaf", m);
        } else if (m.resultAt && t - m.resultAt > Math.max(INTERIM_STALL_MS, deaf) && api.res.some((x) => x && !x.fin)) {
          onStall("interim", m);
        }
      }
    };

    function kill() {
      clearTimeout(retryTimer);
      retryTimer = 0;
      const r = rec;
      rec = null;
      meta = null;
      if (r) {
        r.onstart = r.onaudiostart = r.onspeechstart = r.onresult = r.onerror = r.onend = null;
        try { r.abort(); } catch {}
      }
    }

    function later(ms, markAt) {
      clearTimeout(retryTimer);
      retryMark = markAt;
      retryTimer = setTimeout(() => {
        retryTimer = 0;
        if (wanted && !rec) spawn(retryMark);
      }, ms);
    }

    function stop(code) {
      wanted = false;
      clearInterval(pulse);
      pulse = 0;
      relay.mute();
      onFatal(code);
    }

    function spawn(markAt) {
      clearTimeout(retryTimer);
      retryTimer = 0;
      markAt = Math.max(markAt || now(), now() - MAX_REWIND_MS);

      const track = trackFor(source);
      const viaRelay = !!track && track === relay.track;
      if (!session && !viaRelay) {
        // حالت گرم فقط پشت رله (که سکوت می‌دهد)؛ هرگز صدای واقعی قبل از Alt+L
        wanted = false;
        clearInterval(pulse);
        pulse = 0;
        relay.mute();
        trace("warm", "skipped: relay not usable");
        return;
      }

      const r = new SR();
      r.lang = LANG;
      r.continuous = true;
      r.interimResults = true;
      r.maxAlternatives = 1;

      // تا موتور تازه آماده شود رله صدا را نگه می‌دارد؛ بعد از markAt پخش می‌کند
      if (viaRelay) { if (session) relay.hold(markAt); else relay.mute(); }
      else relay.pass();

      const gen = ++api.gen;
      const m = {
        born: now(), started: false, audio: false, markAt, track, viaRelay, err: "",
        speechAt: 0, resultAt: 0, deafFrom: 0, voiced: 0, audioAt: 0
      };
      trace("spawn", `gen=${gen} source=${viaRelay ? "relay" : track ? "mic" : "default"} ${session ? "replay=" + (now() - markAt) + "ms" : "warm"}`);
      let fatal = null;
      rec = r;
      meta = m;
      api.res = [];

      r.onstart = () => { m.started = true; throws = 0; trace("start", "gen=" + gen + " +" + (now() - m.born) + "ms"); };
      r.onaudiostart = () => {
        m.started = m.audio = true;
        m.audioAt = now();
        if (rec !== r) return;
        trace("audiostart", "gen=" + gen + " +" + (now() - m.born) + "ms");
        if (viaRelay && session) relay.release();
        onAudio(gen);
        if (session && session.closing) api.finish();
      };
      r.onspeechstart = () => {
        if (rec === r) trace("speechstart", "gen=" + gen);
        if (m.resultAt >= m.speechAt) m.speechAt = now();
      };

      r.onresult = (ev) => {
        if (rec !== r) return;
        const t = now();
        if (m.deafFrom) {
          const sample = Math.min(8000, t - m.deafFrom);
          lag = lag ? lag * 0.8 + sample * 0.2 : sample;
        }
        m.resultAt = t;
        m.deafFrom = 0;
        m.voiced = 0;
        if (net.downSince) {
          trace("net", `back after ${t - net.downSince}ms`);
          net.downSince = 0;
          net.fails = 0;
          onNet(false);
        }
        if (viaRelay) {
          relay.strikes = 0;
          relay.suspect = false;
        } else if (relay.suspect) {
          relay.suspect = false;
          relay.offUntil = t + RELAY_PENALTY_MS;
          trace("relay", "recognizer works on the mic but not via the relay → mic directly for a while");
        }
        const out = api.res;
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const x = ev.results[i];
          out[i] = { t: (x[0] && x[0].transcript) || "", fin: x.isFinal };
        }
        out.length = ev.results.length;
        const last = out[out.length - 1];
        trace("result", `gen=${gen} n=${out.length} ${last && last.fin ? "final" : "interim"} ${last ? words(last.t).length : 0} words`);
        onResults(gen);
      };

      r.onerror = (ev) => {
        m.started = true;
        if (rec !== r) return;
        trace("error", "gen=" + gen + " " + ev.error + (ev.message ? " " + ev.message : ""));
        m.err = ev.error;
        if (ev.error === "audio-capture" && track) source = nextSource(source);   // این منبع مشکل دارد
        else if (FATAL.has(ev.error)) fatal = ev.error;
        // no-speech / aborted / network: onend تصمیم می‌گیرد
      };

      r.onend = () => {
        if (rec !== r) return;
        const t = now();
        trace("end", "gen=" + gen + " after " + (t - m.born) + "ms" + (m.err ? " (" + m.err + ")" : ""));
        rec = null;
        meta = null;
        if (session && session.closing) { disarm("user"); return; }   // آخرین کلمه‌ها رسید

        if (!fatal && m.err === "network") {
          // اینترنت/فیلترشکن قطع شد. در جلسه: صبر و تلاش دوباره (صدا در رله
          // می‌ماند و بعد از وصل شدن پخش می‌شود)؛ در حالت گرم: بی‌صدا کنار برو
          if (!session) fatal = "network";
          else {
            if (!net.downSince) net.downSince = t;
            net.fails++;
            if (t - net.downSince > NET_GIVEUP_MS) fatal = "network";
          }
        } else if (!fatal && m.err === "aborted") {
          // کروم هم‌زمان فقط یک تشخیص گفتار اجازه می‌دهد؛ صفحه‌ی دیگری شروع کرد
          if (!session) fatal = "taken";
          else {
            taken = taken.filter((x) => t - x < TAKEN_WINDOW_MS);
            taken.push(t);
            if (taken.length >= TAKEN_LIMIT) fatal = "taken";
          }
        }
        if (fatal) { stop(fatal); return; }
        if (!wanted) return;

        if (m.err === "network") {
          onNet(true);
          const from = m.resultAt ? m.resultAt - NET_CUSHION_MS : m.markAt;
          onCycle(gen);
          later(Math.min(NET_RETRY_MAX_MS, NET_RETRY_MS * 2 ** (net.fails - 1)), from);
          return;
        }
        // کروم جلسه‌اش را بست (عادی است). نسل بعد از همین‌جا (یا از آخرین
        // متنِ موقتِ نهایی‌نشده) می‌شنود تا کلمه‌ای در این فاصله گم نشود.
        const pending = api.res.some((x) => x && !x.fin);
        const from = (pending && m.resultAt ? m.resultAt : t - 300) - CUSHION_MS;
        onCycle(gen);
        respawn(from);
      };

      try {
        if (track) r.start(track);
        else r.start();
      } catch (e) {
        trace("start-threw", "gen=" + gen + " " + (e && e.message));
        rec = null;
        meta = null;
        if (track) source = nextSource(source);
        if (++throws >= 5) {
          throws = 0;
          onStall("throw", m);
          return;
        }
        later(150, markAt);
      }
    }

    /** بلافاصله؛ فقط اگر موتور در حلقه‌ی خرابی افتاده باشد کمی صبر می‌کند */
    function respawn(markAt) {
      const t = now();
      burst = burst.filter((x) => t - x < 4000);
      burst.push(t);
      if (burst.length > 6) later(800, markAt);
      else spawn(markAt);
    }

    return api;
  })();

  /* ---------------------------- موتور گرم ---------------------------- */

  let warmUntil = 0;
  let warmTimer = 0;
  let warmBlockedUntil = 0;   // بعد از قطعی شبکه یا استفاده‌ی صفحه‌ای دیگر، کمی صبر

  /** موتور را تا ms دیگر گرم نگه دار (اگر جلسه‌ای نیست، همین حالا گرمش کن) */
  function warm(ms = WARM_MS) {
    if (!SR || mic.blocked || resetting) return;
    if (ms) warmUntil = Math.max(warmUntil, now() + ms);
    if (now() >= warmUntil) return;
    clearTimeout(warmTimer);
    warmTimer = setTimeout(cool, warmUntil - now() + 50);
    if (!session && now() >= warmBlockedUntil && mic.track && relay.usable) ear.warm();
  }

  // هر ثانیه: موتور گرم را پیش از بسته شدن تازه کن، یا اگر خاموش مانده
  // (رله دیر آماده شد، شبکه برگشت، صفحه‌ی دیگر کارش تمام شد) روشنش کن
  setInterval(() => {
    if (session || now() >= warmUntil) return;
    if (ear.warmIdle) ear.refreshWarm();
    else warm(0);
  }, 1000);

  // کسی از میکروفون استفاده نمی‌کند و «همیشه آماده» هم خاموش است → بسته شود
  setInterval(() => {
    if (mic.stream && !mic.wanted && !mic.pending) mic.close();
  }, 1000);

  addEventListener("online", () => {
    trace("net", "browser is online");
    warmBlockedUntil = 0;
    ear.kick();
  });

  function cool() {
    warmTimer = 0;
    if (session) return;                       // پایان جلسه دوباره گرمش می‌کند
    if (now() < warmUntil) { warmTimer = setTimeout(cool, warmUntil - now() + 50); return; }
    if (ear.warmIdle) { trace("warm", "cooled down"); ear.halt(); }
  }

  /** درمان پله‌ای گیر کردن موتور (توضیح بالای runEngine) */
  function onStall(kind, m) {
    if (resetting || !session) return;
    if (session.closing) { disarm("user"); return; }
    const t = now();
    trace("STALL", `${kind} hard=${health.hard} deaf=${health.deaf} voiced=${m.voiced}ms lastResult=${m.resultAt ? t - m.resultAt + "ms ago" : "none"}`);
    if (t - health.at > HEALTH_DECAY_MS) health.hard = health.deaf = 0;
    health.at = t;

    // از کجا دوباره شنیده شود تا هیچ کلمه‌ای گم نشود
    const from =
      kind === "interim" ? m.resultAt - CUSHION_MS
      : kind === "deaf" ? (m.resultAt ? m.deafFrom - 300 - CUSHION_MS : m.markAt)
      : m.markAt;                                   // start / audio / throw: هیچ‌چیز شنیده نشده بود

    if (kind === "interim") {             // فقط همین نمونه گیر کرده
      ear.recycle({ markAt: from });
      return;
    }

    if (kind === "deaf") {
      // صدا می‌رسد ولی متن نه: نمونه‌ی تازه؛ بار دوم منبع صدا هم عوض می‌شود
      health.deaf++;
      if (health.deaf % 2 === 0) {
        if (m.viaRelay) relay.suspect = true;   // اگر مستقیم روی میکروفون جواب داد، رله مقصر بوده
        ear.recycle({ source: nextSource(ear.source), markAt: from });
        rewire("recognizer hears speech but returns nothing");
      } else {
        ear.recycle({ markAt: from });
      }
      return;
    }

    // start / audio / throw: نمونه اصلاً راه نیفتاد
    health.hard++;
    if (m.viaRelay && ++relay.strikes >= 2) {
      // موتور گفتار دو بار روی track رله راه نیفتاد؛ مدتی مستقیم روی میکروفون
      relay.strikes = 0;
      relay.offUntil = now() + RELAY_PENALTY_MS;
      trace("relay", "recognizer did not start on the relay track twice → mic directly for a while");
    }
    if (health.hard >= 3) { escalate(kind); return; }
    if (health.hard === 2) {
      ear.recycle({ source: relay.usable ? "relay" : nextSource(ear.source), markAt: from });
      rewire("recognizer failed to start twice");
    } else {
      ear.recycle({ markAt: from });
    }
  }

  /**
   * درمان‌های محلی جواب ندادند: از سرویس‌ورکر یک موتور کاملاً تازه بخواه.
   * این سند بسته می‌شود، content.js خودکار به موتور جدید وصل می‌شود و
   * جلسه را ادامه می‌دهد. اگر سقف راه‌اندازی دوباره پر شده بود، به کاربر
   * پیام روشن داده می‌شود (به‌جای گوش دادن بی‌نتیجه).
   */
  function escalate(kind) {
    if (resetting) return;
    resetting = true;
    ear.halt();
    trace("ESCALATE", kind);

    let settled = false;
    const giveUp = () => {
      if (settled) return;
      settled = true;
      resetting = false;
      health.hard = health.deaf = 0;
      const s = session;
      if (s) {
        cast(s, { e: "err", s: "موتور گفتار گیر کرده است. چند ثانیه بعد دوباره Alt+L را بزنید." });
        disarm("error");
      }
      mic.open(true);
    };

    chrome.runtime.sendMessage({ op: "engine-reset", host: HOST, reason: kind, trace: traceReport() }).then(
      (r) => { if (!(r && r.ok)) giveUp(); },
      // بدون جواب: یا این سند همین الان بسته می‌شود، یا سرویس‌ورکر در دسترس نبود
      () => setTimeout(giveUp, 4000)
    );
    // اگر با وجود تأیید، سند بسته نشد
    setTimeout(giveUp, 15000);
  }

  /* ----------------------------- جلسه ------------------------------- */

  const words = (text) => text.trim().split(/\s+/).filter(Boolean);
  const joinRes = (list) => list.map((x) => x.t.trim()).filter(Boolean).join(" ");

  function post(peer, msg) {
    if (peer.dead) return;
    msg.k = ENGINE_ID;
    try { peer.port.postMessage(msg); } catch { peer.dead = true; }
  }

  function cast(s, msg) {
    post(s.writer, msg);
    for (const w of s.watchers) post(w, msg);
  }

  function log(s, label) {
    trace("session", `+${Date.now() - s.t0}ms ${label}`);
  }

  function hush(s) {
    if (s.closing) return;                     // مهلت پایان جلسه را drain تعیین کرده
    clearTimeout(s.quiet);
    s.quiet = setTimeout(() => {
      if (session !== s) return;
      if (ear.netDown) { hush(s); return; }    // در حال وصل شدن دوباره؛ این سکوتِ کاربر نیست
      disarm("quiet");
    }, QUIET_MS);
  }

  /** قطع/وصل شبکه را (فقط در لحظه‌ی تغییر) به صفحه بگو تا HUD وضعیت را نشان دهد */
  function onNet(down) {
    const s = session;
    if (!s || s.netDown === down) return;
    s.netDown = down;
    trace("net", down ? "down — retrying quietly, audio is kept" : "up");
    cast(s, { e: "net", on: down, online: navigator.onLine });
  }

  function arm(peer, t0) {
    // این موتور در حال جایگزین شدن است؛ content.js بلافاصله به موتور تازه وصل می‌شود
    if (resetting) { post(peer, { e: "busy" }); return; }
    if (session) disarm(session.writer === peer ? "restart" : "handover");

    if (!SR) {
      post(peer, { e: "err", s: "این مرورگر موتور تشخیص گفتار ندارد؛ از گوگل کروم استفاده کنید." });
      post(peer, { e: "end", why: "error" });
      return;
    }
    if (mic.blocked) {
      chrome.runtime.sendMessage({ op: "need-permission" }).catch(() => {});
      post(peer, { e: "err", s: "میکروفون هنوز فعال نشده؛ صفحه‌ی راه‌اندازی باز شد." });
      post(peer, { e: "end", why: "error" });
      return;
    }

    const t = now();
    const key = t0 && t0 <= t && t - t0 < PRESS_WINDOW_MS ? t0 : t;
    const s = session = {
      writer: peer,
      watchers: new Set(),
      t0: key,
      live: false,
      first: false,
      interim: "",
      gen: null,        // null یعنی «اولین نسلی که نتیجه داد را بپذیر»
      cur: 0,           // اولین نتیجه‌ای که هنوز به نویسنده تحویل نشده
      quiet: 0,
      last: [],         // کلمات آخرین جمله‌ی نهایی‌شده
      lastAt: 0,
      lastWindow: 0,
      echoKey: "",      // جمله‌ی فعلی (نسل:اندیس) که حکم پژواک برایش گرفته شده
      echoRef: null,    // اگر جمله‌ی فعلی با تکرار جمله‌ی قبلی شروع شود، این کلمات حذف می‌شوند
      seam: false,      // نسل بعدی بازپخش است؛ هم‌پوشانی مرزش حذف شود
      seamGen: 0,
      seamRef: null,
      netDown: false,
      closing: 0        // لحظه‌ی کلیدِ پایان؛ از آن به بعد فقط منتظر آخرین کلمه‌ها هستیم
    };
    lastUseAt = t;
    // میکروفون بسته است، یا باز است ولی فریمی از آن نمی‌رسد؟
    const ready = !!mic.track && (relay.usable || !relay.ready || t < relay.offUntil);
    post(peer, { e: "on", role: "writer", ready });
    trace("ARM", `key ${t - key}ms ago tab=${peer.tab}`);

    hush(s);
    if (ready) { listen(s, key); return; }
    openMic().then(() => { if (session === s) listen(s, key); });
  }

  /** میکروفون را باز می‌کند و تا رسیدن اولین صدای واقعی (یا مهلت) صبر می‌کند */
  async function openMic() {
    const since = now();
    if (!mic.track) await mic.open();
    while (relay.ready && relay.lastBeat <= since && now() >= relay.offUntil && now() - since < GUM_TIMEOUT_MS + FIRST_FRAME_MS) {
      if (mic.track && now() - mic.lastFresh > FIRST_FRAME_MS && now() - since > FIRST_FRAME_MS) break;
      if (!mic.track && !mic.pending) break;
      await sleep(15);
    }
  }

  function listen(s, key) {
    // از لحظه‌ی فشردن کلید (نه لحظه‌ی آماده شدن موتور) شنیده می‌شود
    const how = ear.run({ source: "relay", markAt: key - PREROLL_MS });
    if (how !== "fresh") {
      // موتور گرم: نتایجش از همین لحظه مال این جلسه است
      s.gen = ear.gen;
      s.cur = ear.res.length;
    }
    // صدا از لحظه‌ی کلید در رله نگه داشته می‌شود: کاربر همین حالا می‌تواند
    // حرف بزند، حتی اگر موتور هنوز در حال وصل شدن باشد (هیچ کلمه‌ای گم نمی‌شود)
    if (how !== "fresh" || ear.viaRelay) {
      s.live = true;
      cast(s, { e: "live" });
    }
    log(s, how === "warm" ? "warm engine adopted — zero start-up delay"
      : how === "warming" ? "warm engine still connecting — audio held from the key press"
      : ear.viaRelay ? "fresh engine — audio held from the key press" : "fresh engine (no relay)");
  }

  /**
   * پایان جلسه با Alt+L. متن همیشه کمی عقب‌تر از صداست؛ قطع فوری یعنی گم شدن
   * آخرین کلمه‌ها روی اینترنت کند. از این لحظه هیچ صدای تازه‌ای فرستاده
   * نمی‌شود، ولی تا رسیدن متنِ چیزهایی که گفته شده صبر می‌کنیم.
   */
  function drain(s) {
    if (s.closing) return;
    if (!ear.pending) { disarm("user"); return; }
    s.closing = now();
    clearTimeout(s.quiet);
    if (relay.mode === "pass") relay.mute();
    ear.finish();
    const ms = Math.min(DRAIN_MAX_MS, Math.max(DRAIN_MIN_MS, ear.lag * 2 + FLUSH_MS));
    trace("DRAIN", `waiting for the last words (max ${Math.round(ms)}ms)`);
    s.quiet = setTimeout(() => { if (session === s) disarm("user"); }, ms);
  }

  /**
   * @param why   user | quiet | cancel | gone | error | handover | restart
   * @param flush متن موقت آخر نهایی شود؟ (در Enter خود صفحه این کار را کرده)
   */
  function disarm(why, flush = true) {
    const s = session;
    if (!s) return;
    session = null;
    clearTimeout(s.quiet);
    trace("DISARM", why + (s.interim ? ` (pending ${words(s.interim).length} words)` : "") + (s.closing ? ` drained in ${now() - s.closing}ms` : ""));
    lastUseAt = now();
    if (why !== "error") warmUntil = Math.max(warmUntil, now() + WARM_MS);   // میکروفون تا آن موقع باز می‌ماند
    ear.halt();   // همین حالا؛ جلسه‌ی بعدی هرگز نتیجه‌ی جلسه‌ی قبل را نمی‌بیند

    if (why === "cancel") cast(s, { e: "x" });
    else if (flush && s.interim) cast(s, { e: "f", s: s.interim });
    cast(s, { e: "end", why });

    relay.saveGain();
    // رله در دسترس نبود؟ گاه‌به‌گاه (نه هر بار) دوباره امتحان شود
    if (!relay.ready && !relay.building && now() - relay.builtAt > 60000) relay.build();
    // احتمالاً کاربر به‌زودی دوباره Alt+L می‌زند: موتور تازه و گرم آماده باشد
    mic.open().then(() => { if (!session && why !== "error") warm(); });
  }

  function onAudio(gen) {
    const s = session;
    if (!s || s.live || (s.gen !== null && s.gen !== gen)) return;
    s.live = true;
    cast(s, { e: "live" });
    log(s, "میکروفون واقعاً باز شد — از اینجا هرچه بگویید ثبت می‌شود");
  }

  /**
   * دو نوع تکرار حذف می‌شود:
   *  پژواک: گاهی موتور کروم جمله‌ای را که همین الان نهایی کرده، دوباره در
   *    ابتدای جمله‌ی بعد تکرار می‌کند. حکمش یک بار در شروع هر جمله گرفته
   *    می‌شود (فقط اگر کمتر از ۲ ثانیه گذشته باشد و آن جمله حداقل دو کلمه
   *    داشته باشد)، تا تکرار عمدی کاربر حذف نشود.
   *  درز: اولین جمله‌ی نسلی که از رله بازپخش شده ممکن است با چند کلمه‌ی
   *    آخرِ متنِ نوشته‌شده هم‌پوشانی داشته باشد؛ همان کلمه‌ها حذف می‌شوند.
   */
  const ECHO_WINDOW_MS = 2000;

  function stripEcho(s, gen, text) {
    const key = gen + ":" + s.cur;
    if (s.echoKey !== key) {
      s.echoKey = key;
      s.echoRef = s.last.length >= 2 && Date.now() - s.lastAt < s.lastWindow ? s.last : null;
      s.seamRef = s.seamGen === gen && s.cur === 0 && s.last.length ? s.last : null;
    }
    if (!text || (!s.echoRef && !s.seamRef)) return text;
    let w = words(text);
    const before = w.length;

    const ref = s.echoRef;
    if (ref) {
      const n = Math.min(w.length, ref.length);
      let same = true;
      for (let i = 0; i < n; i++) {
        if (w[i] !== ref[i]) { same = false; break; }
      }
      if (same) w = w.slice(n);
      else s.echoRef = null;                 // واقعاً جمله‌ی تازه است
    }

    const seam = s.seamRef;
    if (seam && w.length) {
      for (let k = Math.min(SEAM_MAX_WORDS, seam.length, w.length); k > 0; k--) {
        let hit = true;
        for (let i = 0; i < k; i++) {
          if (w[i] !== seam[seam.length - k + i]) { hit = false; break; }
        }
        if (hit) { w = w.slice(k); break; }
      }
    }
    return w.length === before ? text : w.join(" ");
  }

  function commit(s, text, window = ECHO_WINDOW_MS) {
    cast(s, { e: "f", s: text });
    trace("WRITE", `${words(text).length} words`);
    s.last = words(text);
    s.lastAt = Date.now();
    s.lastWindow = window;
  }

  /**
   * گاهی گوگل متن موقتی را که قبلاً فرستاده، بدون نسخه‌ی نهایی پس می‌گیرد
   * (معمولاً درست قبل از قطع و وصل شدن جلسه‌اش). آن کلمه‌ها را کاربر گفته و
   * روی صفحه دیده است؛ نگهشان می‌داریم. اگر گوگل بعداً همان‌ها را دوباره
   * فرستاد، فیلتر پژواک (با پنجره‌ی بلندتر) تکرارشان را حذف می‌کند.
   * یک کلمه‌ی تنها نگه داشته نمی‌شود؛ ممکن است واقعاً نویز بوده باشد.
   */
  const KEEP_MIN_WORDS = 2;
  const KEEP_ECHO_WINDOW_MS = 8000;

  function keepWithdrawn(s) {
    if (words(s.interim).length < KEEP_MIN_WORDS) return false;
    commit(s, s.interim, KEEP_ECHO_WINDOW_MS);
    s.interim = "";
    s.echoKey = "";             // اگر همین جمله دوباره آمد، حکم پژواک از نو گرفته شود
    return true;
  }

  function onResults(gen) {
    const s = session;
    if (!s) return;
    if (s.gen === null) {
      s.gen = gen;
      s.cur = 0;
      if (s.seam) { s.seamGen = gen; s.seam = false; }
    }
    if (gen !== s.gen) return;
    health.hard = health.deaf = 0;      // موتور واقعاً کار می‌کند

    const r = ear.res;
    let changed = false;
    let finalized = false;

    while (s.cur < r.length && r[s.cur].fin) {
      const raw = r[s.cur].t.trim();
      const text = stripEcho(s, gen, raw);
      s.cur++;
      finalized = true;
      if (text) {
        commit(s, text);
        changed = true;
      } else if (s.interim && !raw && keepWithdrawn(s)) {
        changed = true;                  // نسخه‌ی نهایی خالی آمد؛ کلمه‌های دیده‌شده می‌مانند
      } else if (s.interim) {
        cast(s, { e: "i", s: "" });      // متن موقتی که فقط پژواک بود پاک شود
        changed = true;
      }
      s.interim = "";
    }

    const rawInterim = s.cur < r.length ? joinRes(r.slice(s.cur)) : "";
    if (!rawInterim && !finalized && s.interim && keepWithdrawn(s)) changed = true;
    const interim = rawInterim ? stripEcho(s, gen, rawInterim) : "";
    if (interim !== s.interim) {
      s.interim = interim;
      cast(s, { e: "i", s: interim });
      changed = true;
    }

    if (changed) {
      if (!s.first) { s.first = true; log(s, "اولین متن رسید"); }
      hush(s);
    }
  }

  /** نسل تمام شد و نسل بعد همین الان ساخته می‌شود: متن معلق گم نشود */
  function onCycle(gen) {
    const s = session;
    if (!s) return;
    if (s.gen === gen) {
      if (s.interim) commit(s, s.interim);
      s.interim = "";
      s.gen = null;
    }
    s.seam = true;              // نسل بعد بخشی از صدا را دوباره می‌شنود
  }

  function onFatal(code) {
    if (!session) {
      // موتور گرم بی‌سروصدا کنار می‌رود و کمی بعد خودش دوباره امتحان می‌کند
      trace("warm", "stopped: " + code);
      if (code === "network") warmBlockedUntil = now() + 10000;
      else if (code === "taken") warmBlockedUntil = now() + 30000;
      else if ((code === "not-allowed" || code === "service-not-allowed") && HOST === "offscreen" && mic.perm === "granted") {
        reportBroken("not-allowed despite granted permission");
      }
      return;
    }
    if (code === "not-allowed" || code === "service-not-allowed") {
      if (HOST === "offscreen" && mic.perm === "granted") {
        // اجازه داریم ولی offscreen رد شد → محدودیت میزبان؛ جلسه در تب ادامه می‌یابد
        reportBroken("not-allowed despite granted permission");
        return;
      }
      chrome.runtime.sendMessage({ op: "need-permission" }).catch(() => {});
    }
    if (code === "audio-capture") rewire("audio-capture error");
    const s = session;
    if (s) {
      cast(s, { e: "err", s: friendly(code) });
      disarm("error", true);
    }
  }

  function reportBroken(reason) {
    trace("host", "unusable: " + reason);
    chrome.runtime.sendMessage({ op: "engine-broken", host: HOST, reason }).catch(() => {});
  }

  function friendly(code) {
    switch (code) {
      case "not-allowed":
      case "service-not-allowed": return "دسترسی به میکروفون مجاز نیست.";
      case "audio-capture": return "میکروفون پیدا نشد. اتصال سخت‌افزار را بررسی کنید.";
      case "language-not-supported": return "زبان فارسی در این موتور پشتیبانی نمی‌شود.";
      case "network": return "۳۰ ثانیه اتصال به سرویس گفتار گوگل برقرار نشد. اینترنت یا فیلترشکن را بررسی کنید و دوباره Alt+L بزنید.";
      case "taken": return "یک صفحه‌ی دیگر هم‌زمان از تشخیص گفتار کروم استفاده می‌کند. آن را ببندید و دوباره Alt+L بزنید.";
      default: return "خطای موتور گفتار: " + (code || "نامشخص");
    }
  }

  /* --------------------------- پورت‌ها ------------------------------ */

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== PORT_NAME) return;
    const peer = { port, tab: port.sender && port.sender.tab ? port.sender.tab.id : null, dead: false };

    port.onMessage.addListener((m) => {
      const s = session;
      const mine = s && s.writer === peer;
      switch (m && m.c) {
        case "toggle": {
          const t = now();
          if (t - lastToggleAt < TOGGLE_DEDUPE_MS) return;
          lastToggleAt = t;
          if (mine) disarm("user");
          else arm(peer, m.t);
          break;
        }
        case "start":       // صفحه می‌گوید «شروع کن» (کلید، یا اتصال دوباره وسط جلسه)
          // صفحه منبع حقیقت است: حتی اگر موتور فکر کند جلسه‌ی همین صفحه باز
          // است، از نو شروع می‌شود؛ هرگز «شروع» به «توقف» تبدیل نمی‌شود
          arm(peer, m.t);
          break;
        case "warm":        // کاربر روی یک کادر متن کلیک کرد
          if (cfg.alwaysReady && now() - lastUseAt < RECENT_USE_MS) warm();
          break;
        case "stop":
          if (!mine) break;
          if (m.drain) drain(s);
          else disarm("user", m.flush !== false);
          break;
        case "cancel":
          if (mine) disarm("cancel");
          break;
        case "watch":       // فریم اصلی فقط HUD را نشان می‌دهد
          if (s && s.writer.tab === peer.tab && !mine) {
            s.watchers.add(peer);
            post(peer, { e: "on", role: "watch" });
            if (s.live) post(peer, { e: "live" });
          }
          break;
      }
    });

    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      peer.dead = true;
      if (session && session.writer === peer) disarm("gone");
      else if (session) session.watchers.delete(peer);
    });

    post(peer, { e: "hi" });
  });

  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    switch (m && m.op) {
      case "ping":          // سرویس‌ورکر: «زنده‌ای؟» + وضعیت برای پنجره‌ی افزونه
      case "status":
        reply({
          pong: true, host: HOST, perm: cfg.consent ? mic.perm : "prompt", active: !!session,
          mic: !!mic.track, relay: relay.usable, sr: !!SR, resetting,
          warm: ear.warmIdle, micLabel: mic.label, gain: relay.gainNow
        });
        return;
      case "trace":
        reply({ text: traceReport() });
        return;
      case "config":
        setConfig(m.cfg);
        return;
      case "mic-granted":
        mic.perm = "granted";
        mic.open().then(() => { if (!relay.ready) relay.build(); });
        return;
      case "refresh":       // بعد از خواب سیستم: میکروفون، رله و شمارنده‌های سلامت از نو
        health.hard = health.deaf = 0;
        rewire("system woke up");
        if (!session && !relay.building && (!relay.ready || now() - relay.lastBeat > 1500)) relay.build();
        return;
    }
  });

  /* ---------------------------- راه‌اندازی --------------------------- */

  function setConfig(c) {
    if (!c) return;
    cfg.consent = !!c.consent;
    cfg.alwaysReady = !!c.alwaysReady;
    trace("config", JSON.stringify(cfg));
    if (mic.blocked) mic.close();
    else mic.open();                 // فقط اگر لازم باشد باز می‌شود (mic.wanted)
  }

  async function loadConfig() {
    for (let i = 0; i < 5; i++) {
      const c = await chrome.runtime.sendMessage({ op: "get-config" }).catch(() => null);
      if (c) return c;
      await sleep(200);
    }
    return null;
  }

  if (!SR) {
    trace("engine", "SpeechRecognition is not available in this browser");
    return;
  }

  (async () => {
    try {
      const st = await navigator.permissions.query({ name: "microphone" });
      mic.perm = st.state;
      st.onchange = () => {
        mic.perm = st.state;
        if (mic.blocked) mic.close();
        else mic.open().then(() => { if (!relay.ready) relay.build(); });
      };
    } catch {}
    setConfig(await loadConfig());
    await mic.open();
    await relay.build();
    trace("engine", `up — host=${HOST} mic=${mic.perm} relay=${relay.ready}`);
  })();

  if (HOST === "tab") document.body.classList.add("engine-host");
}

/* ================================================================== */
/* صفحه‌ی راه‌اندازی                                                     */
/* ================================================================== */

function runSetup() {
  const $ = (id) => document.getElementById(id);
  const store = chrome.storage.local;
  let tryLoaded = false;

  const show = (on) => {
    document.body.classList.toggle("ready", on);
    if (on && !tryLoaded) {
      // همان اسکریپت صفحه‌ها؛ کادر آزمایش دقیقاً مثل یک سایت واقعی کار می‌کند
      tryLoaded = true;
      const s = document.createElement("script");
      s.src = "content.js";
      document.body.appendChild(s);
    }
  };

  async function refresh() {
    const c = await store.get({ consent: false, alwaysReady: false });
    let perm = "prompt";
    try { perm = (await navigator.permissions.query({ name: "microphone" })).state; } catch {}
    $("always").checked = c.alwaysReady;
    show(c.consent && perm === "granted");
  }

  $("always").addEventListener("change", (e) => store.set({ alwaysReady: e.target.checked }));

  $("grant").addEventListener("click", async () => {
    $("error").hidden = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
    } catch (e) {
      $("error").textContent = e && e.name === "NotFoundError"
        ? "هیچ میکروفونی پیدا نشد. میکروفون یا هدست را وصل کنید و دوباره بزنید."
        : "کروم اجازه نداد. روی آیکن کنار نوار آدرس بزنید، میکروفون را روی Allow بگذارید و دوباره امتحان کنید.";
      $("error").hidden = false;
      return;
    }
    await store.set({ consent: true, alwaysReady: $("always").checked });
    await chrome.runtime.sendMessage({ op: "boot" }).catch(() => {});
    chrome.runtime.sendMessage({ op: "mic-granted" }).catch(() => {});
    show(true);
    $("try").focus();
  });

  $("revoke").addEventListener("click", async () => {
    await store.set({ consent: false, alwaysReady: false });
    location.reload();
  });

  refresh();
}
