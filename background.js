/**
 * arya-voice — Service Worker
 *
 * در این معماری سرویس‌ورکر عمداً «خارج از مسیر داغ» است:
 *   کلید Alt+L  →  content.js  ──(یک پورت مستقیم)──►  موتور (offscreen)
 * هیچ پیامی از متن گفتار از اینجا عبور نمی‌کند، پس خوابیدن/بیدار شدن
 * سرویس‌ورکر هیچ تأخیری به تایپ اضافه نمی‌کند.
 *
 * کار این فایل «نگهداری و خوددرمانی» است:
 *   - زنده نگه‌داشتن میزبان موتور (offscreen، یا در صورت خرابی، تب سنجاق‌شده)
 *   - بررسی سلامت موتور هر یک دقیقه و راه‌اندازی دوباره‌ی خودکار اگر جواب ندهد
 *   - بعد از خواب/بیدار شدن سیستم، میکروفون موتور تازه می‌شود
 *   - مسیر پشتیبان میانبر (chrome.commands و دکمه‌ی پنجره‌ی افزونه)
 *   - تنظیمات و حافظه‌ی موتور (offscreen به chrome.storage دسترسی ندارد)
 */

const ENGINE_URL = chrome.runtime.getURL("offscreen.html");
const TAB_HOST_URL = chrome.runtime.getURL("dictation.html?engine=1");
const SETUP_URL = chrome.runtime.getURL("dictation.html");

const BLOCKED = /^(chrome|edge|about|devtools|chrome-untrusted|chrome-extension|view-source):|^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|microsoftedge\.microsoft\.com)/;

const PING_TIMEOUT_MS = 1500;
const RESET_LIMIT = 3;                 // حداکثر راه‌اندازی دوباره‌ی خودکار…
const RESET_WINDOW_MS = 3 * 60_000;    // …در این بازه (جلوگیری از حلقه)
const WAKE_GAP_MS = 150_000;           // فاصله‌ی غیرعادی بین دو تیک = سیستم خواب بوده
const HEALTH_ALARM = "engine-health";
// فقط تا بسته شدن مرورگر؛ حکم «offscreen کار نمی‌کند» دیگر دائمی نیست
const DEMOTE_KEY = "offscreenBroken";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// تور ایمنی: هیچ خطای پیش‌بینی‌نشده‌ای در صفحه‌ی خطاهای کروم (chrome://extensions) ثبت نشود
self.addEventListener("unhandledrejection", (e) => e.preventDefault());
self.addEventListener("error", (e) => e.preventDefault());

/* ------------------------------------------------------------------ */
/* میزبان موتور                                                         */
/* ------------------------------------------------------------------ */

// همه‌ی کارهای چرخه‌ی عمر موتور پشت سر هم اجرا می‌شوند؛ هیچ دو ساخت/بستنی هم‌زمان نیست
let chain = Promise.resolve();
function serial(fn) {
  // هرگز reject نمی‌شود: خرابی یک مرحله فقط یعنی «موتور نیست» (null)
  const run = chain.then(() => fn()).catch(() => null);
  chain = run;
  return run;
}

const session = {
  get: (key) => chrome.storage.session.get(key).then((o) => o[key], () => undefined),
  set: (obj) => chrome.storage.session.set(obj).catch(() => {}),
  remove: (key) => chrome.storage.session.remove(key).catch(() => {})
};

const offscreenDemoted = async () => !!(await session.get(DEMOTE_KEY));

const hasOffscreen = async () => {
  try {
    const found = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return found.length > 0;
  } catch {
    return false;
  }
};

const tabHosts = () =>
  chrome.tabs.query({ url: SETUP_URL + "*" })
    .then((tabs) => tabs.filter((t) => (t.url || t.pendingUrl || "").includes("engine=1")))
    .catch(() => []);

/** موتور زنده است و جواب می‌دهد؟ (وضعیتش را برمی‌گرداند) */
async function ping(timeout = PING_TIMEOUT_MS) {
  const r = await Promise.race([
    // catch پیش از race: جواب دیرهنگام/بسته شدن پورت بعد از مهلت هم خطای رهاشده نسازد
    chrome.runtime.sendMessage({ op: "ping" }).catch(() => null),
    sleep(timeout).then(() => null)
  ]);
  return r && r.pong ? r : null;
}

async function waitReady(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await ping(700)) return true;
    await sleep(150);
  }
  return false;
}

async function closeHosts() {
  try { if (await hasOffscreen()) await chrome.offscreen.closeDocument(); } catch {}
  for (const t of await tabHosts()) await chrome.tabs.remove(t.id).catch(() => {});
}

/** دقیقاً یک موتور تضمین می‌کند. فقط از داخل serial صدا زده شود. */
async function bootEngine() {
  if (chrome.offscreen && !(await offscreenDemoted())) {
    const removeTabs = async () => { for (const t of await tabHosts()) chrome.tabs.remove(t.id).catch(() => {}); };
    if (await hasOffscreen()) {
      await removeTabs();
      return "offscreen";
    }
    try {
      await chrome.offscreen.createDocument({
        url: ENGINE_URL,
        reasons: ["USER_MEDIA"],
        justification: "موتور تشخیص گفتار فارسی همیشه آماده، بدون باز کردن تب"
      });
      await removeTabs();              // دو موتور هم‌زمان یعنی متن دوبار تایپ می‌شود
      return "offscreen";
    } catch {
      if (await hasOffscreen()) return "offscreen";
    }
  }

  const tabs = await tabHosts();
  for (const t of tabs.slice(1)) chrome.tabs.remove(t.id).catch(() => {});
  let tab = tabs[0];
  if (!tab) {
    tab = await chrome.tabs.create({ url: TAB_HOST_URL, pinned: true, active: false, index: 0 });
  } else if (tab.discarded || tab.status === "unloaded") {
    // کروم برای صرفه‌جویی حافظه تب را خوابانده بود → موتور مرده بود
    await chrome.tabs.reload(tab.id).catch(() => {});
  } else {
    return "tab";
  }
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  await waitReady(6000);
  return "tab";
}

const ensureEngine = () => serial(bootEngine);

const restartEngine = () => serial(async () => {
  await closeHosts();
  return bootEngine();
});

/** راه‌اندازی دوباره‌ی خودکار مجاز است؟ (جلوی حلقه‌ی بی‌پایان را می‌گیرد) */
async function reserveReset() {
  const now = Date.now();
  const list = ((await session.get("engineResets")) || []).filter((t) => now - t < RESET_WINDOW_MS);
  if (list.length >= RESET_LIMIT) return false;
  list.push(now);
  await session.set({ engineResets: list });
  return true;
}

/** مطمئن می‌شود موتور هست و واقعاً جواب می‌دهد؛ اگر نه، از نو می‌سازدش */
async function checkEngine() {
  await ensureEngine();
  let st = await ping();
  if (!st && await reserveReset()) {
    await restartEngine();
    st = await ping();
  }
  return st;
}

async function demoteOffscreen() {
  await session.set({ [DEMOTE_KEY]: true });
  return restartEngine();
}

async function openSetup() {
  const [existing] = await chrome.tabs.query({ url: SETUP_URL }).catch(() => []);
  if (existing) {
    chrome.tabs.update(existing.id, { active: true }).catch(() => {});
    chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
  } else {
    chrome.tabs.create({ url: SETUP_URL, active: true }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* تنظیمات و حافظه‌ی موتور                                               */
/* ------------------------------------------------------------------ */

/** consent: کاربر در صفحه‌ی راه‌اندازی موافقت کرده · alwaysReady: میکروفون همیشه باز بماند */
const CONFIG = { consent: false, alwaysReady: false };
const readConfig = () => chrome.storage.local.get(CONFIG).catch(() => ({ ...CONFIG }));

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local" || !Object.keys(CONFIG).some((k) => k in changes)) return;
  chrome.runtime.sendMessage({ op: "config", cfg: await readConfig() }).catch(() => {});
});

/** بلندی یادگرفته‌شده‌ی هر میکروفون، تا دفعه‌ی بعد از اولین کلمه درست باشد */
async function saveGain(label, gain) {
  if (!label || !(gain > 0)) return;
  const { agc = {} } = await chrome.storage.local.get("agc");
  delete agc[label];
  agc[label] = gain;                       // تازه‌ترین در انتها
  for (const old of Object.keys(agc).slice(0, -12)) delete agc[old];
  await chrome.storage.local.set({ agc });
}

/** باقی‌مانده‌های نسخه‌های قبل: تنظیمات حذف‌شده و تب سنجاق‌شده‌ی قدیمی موتور */
async function cleanupLegacy() {
  await chrome.storage.local.remove(["onDevice", "mode", "deviceId", "vocab", "noisy", "fixes", "offscreenBroken"]).catch(() => {});
  await chrome.storage.session?.remove("aryaVoiceState").catch(() => {});
  const old = await chrome.tabs.query({ url: SETUP_URL, pinned: true }).catch(() => []);
  for (const t of old) chrome.tabs.remove(t.id).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* نگهبان سلامت                                                         */
/* ------------------------------------------------------------------ */

function scheduleHealth() {
  chrome.alarms.get(HEALTH_ALARM).then((a) => {
    if (!a) chrome.alarms.create(HEALTH_ALARM, { periodInMinutes: 1 });
  }, () => {});
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== HEALTH_ALARM) return;
  try {
    const now = Date.now();
    const lastTick = (await session.get("lastTick")) || now;
    await session.set({ lastTick: now });

    // در حالت تب سنجاق‌شده، اگر کاربر تب را بسته، از پس‌زمینه دوباره بازش نکن
    if (await offscreenDemoted() && (await tabHosts()).length === 0) return;

    await checkEngine();
    if (now - lastTick > WAKE_GAP_MS) {
      // سیستم خواب بوده: میکروفون باز‌مانده ممکن است بی‌صدا شده باشد
      chrome.runtime.sendMessage({ op: "refresh", why: "wake" }).catch(() => {});
    }
  } catch {}
});

scheduleHealth();

chrome.runtime.onStartup.addListener(() => {
  scheduleHealth();
  ensureEngine();
});

chrome.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  try {
    // قبل از نسخه‌ی ۴ میکروفون همیشه آماده بود؛ برای همان کاربر رفتار عوض نشود
    if (reason === "update" && parseInt(previousVersion, 10) < 4) {
      await chrome.storage.local.set({ consent: true, alwaysReady: true });
    }
    await session.remove(DEMOTE_KEY);
    await session.remove("engineResets");
    if (reason === "update") await cleanupLegacy();
    scheduleHealth();
    ensureEngine();
    injectIntoOpenTabs();
    if (reason === "install") openSetup();
  } catch {}
});

/* ------------------------------------------------------------------ */
/* مسیر پشتیبان میانبر                                                  */
/* ------------------------------------------------------------------ */

const NO_RECEIVER = Symbol("no-receiver");

const tell = (tabId, msg, frameId) =>
  chrome.tabs.sendMessage(tabId, msg, frameId === undefined ? undefined : { frameId })
    .catch((e) => (/Receiving end does not exist/i.test(e?.message) ? NO_RECEIVER : undefined));

async function inject(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content.js"] });
    return true;
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      return true;
    } catch {
      return false;
    }
  }
}

async function injectIntoOpenTabs() {
  const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*", "file:///*"] }).catch(() => []);
  for (const t of tabs) if (!t.discarded) inject(t.id);
}

/** پیام کوتاه روی آیکن افزونه (بدون نیاز به مجوز اعلان) */
let flagTimer = 0;
function flag(message) {
  clearTimeout(flagTimer);
  chrome.action.setBadgeBackgroundColor({ color: "#d97706" }).catch(() => {});
  chrome.action.setBadgeText({ text: "!" }).catch(() => {});
  chrome.action.setTitle({ title: message }).catch(() => {});
  flagTimer = setTimeout(() => {
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
    chrome.action.setTitle({ title: "" }).catch(() => {});
  }, 8000);
}

const NOT_HERE = "اینجا کار نمی‌کند. وارد یک وب‌سایت شوید، روی کادر متن کلیک کنید و Alt+L بزنید.";
const activeTab = async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
/** url فقط برای صفحه‌هایی که به آن‌ها دسترسی داریم پر است */
const usable = (tab) => !!(tab && tab.id && tab.url && !BLOCKED.test(tab.url));

/**
 * فقط فریمی که واقعاً فوکوس دارد جواب می‌دهد؛ اگر هیچ فریمی فوکوس نداشت
 * (مثلاً فوکوس در نوار آدرس بود) فریم اصلی با آخرین فیلد انتخاب‌شده کار می‌کند.
 */
async function commandToggle(tab) {
  try { await commandToggleInner(tab); } catch {}
}

async function commandToggleInner(tab) {
  tab ??= await activeTab();
  if (!usable(tab)) { flag(NOT_HERE); return; }

  ensureEngine();
  let reply = await tell(tab.id, { op: "cmd-toggle" });
  if (reply === NO_RECEIVER) {
    if (!(await inject(tab.id))) {
      flag("روی این صفحه اجازه‌ی اجرا نیست. صفحه را رفرش کنید یا سایت دیگری را امتحان کنید.");
      return;
    }
    reply = await tell(tab.id, { op: "cmd-toggle" });
  }
  if (!reply?.took) tell(tab.id, { op: "cmd-toggle", force: true }, 0);
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "toggle-dictation") commandToggle(tab);
});

/* ------------------------------------------------------------------ */
/* پیام‌ها                                                               */
/* ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  switch (msg?.op) {
    case "boot":            // content یا popup: «موتور را بالا بیاور»
      ensureEngine().then((host) => reply({ host }), () => reply({ host: null }));
      return true;

    case "heal":            // content: «موتور جواب نداد» → بررسی واقعی و در صورت نیاز ساخت دوباره
      checkEngine().then((st) => reply({ ok: !!st }), () => reply({ ok: false }));
      return true;

    case "engine-status":   // popup
      checkEngine().then((st) => reply(st ? { ok: true, ...st } : { ok: false }), () => reply({ ok: false }));
      return true;

    case "reset-engine":    // popup: دکمه‌ی «راه‌اندازی دوباره»؛ محدودیت‌ها هم پاک می‌شوند
      (async () => {
        await session.remove("engineResets");
        await session.remove(DEMOTE_KEY);
        await restartEngine();
        const st = await ping();
        reply(st ? { ok: true, ...st } : { ok: false });
      })().catch(() => reply({ ok: false }));
      return true;

    case "get-trace":       // popup: گزارش عیب‌یابی موتور فعلی + موتور قبلی (اگر از نو ساخته شده)
      (async () => {
        let current = null;
        const r = await Promise.race([
          chrome.runtime.sendMessage({ op: "trace" }).catch(() => null),
          sleep(2000).then(() => null)
        ]);
        current = r && r.text;
        const previous = await session.get("lastTrace");
        const parts = [current || "(موتور فعلی جواب نداد)"];
        if (previous) parts.push("\n===== موتور قبلی (پیش از راه‌اندازی دوباره) =====\n" + previous);
        reply({ text: parts.join("\n") });
      })().catch(() => reply({ text: "" }));
      return true;

    case "engine-reset":    // خود موتور: «گیر کرده‌ام، یک موتور تازه بساز»
      if (msg.trace) session.set({ lastTrace: msg.trace });
      (async () => {
        let ok = await reserveReset();
        if (!ok && msg.host === "offscreen" && chrome.offscreen && !(await offscreenDemoted())) {
          // offscreen پشت سر هم گیر کرد → تا بسته شدن مرورگر از تب سنجاق‌شده استفاده کن
          await session.set({ [DEMOTE_KEY]: true });
          ok = true;
        }
        reply({ ok });
        if (ok) setTimeout(() => restartEngine(), 50);
      })().catch(() => reply({ ok: false }));
      return true;

    case "engine-broken":   // میزبان offscreen ذاتاً با موتور گفتار سازگار نیست
      if (msg.host === "offscreen") demoteOffscreen().catch(() => {});
      return;

    case "get-config":
      readConfig().then(reply);
      return true;

    case "agc-get":
      chrome.storage.local.get("agc").then((o) => reply({ gain: (o.agc && o.agc[msg.label]) || 0 }), () => reply(null));
      return true;

    case "agc-set":
      serial(() => saveGain(msg.label, msg.gain));
      return;

    case "need-permission":
      openSetup();
      return;

    case "toggle":          // دکمه‌ی پنجره‌ی افزونه
      activeTab().then((tab) => {
        if (!usable(tab)) { reply({ ok: false, error: NOT_HERE }); return; }
        reply({ ok: true });
        // پنجره‌ی افزونه بسته شود تا فوکوس به کادر متن (حتی داخل iframe) برگردد
        setTimeout(() => commandToggle(tab), 120);
      }, () => reply({ ok: false, error: NOT_HERE }));
      return true;

    case "hud-attach":      // فیلد داخل iframe است؛ HUD را فریم اصلی نشان بدهد
      if (sender.tab?.id != null) tell(sender.tab.id, { op: "hud-attach" }, 0);
      return;
  }
});
