/**
 * پنجره‌ی افزونه: وضعیت، دکمه‌ی شروع، و راه‌اندازی دوباره‌ی موتور با یک کلیک
 * (به‌جای خاموش و روشن کردن افزونه). وضعیت را سرویس‌ورکر از خود موتور می‌پرسد
 * و اگر موتور جواب ندهد، همان لحظه خودکار از نو می‌سازدش.
 */

const $ = (id) => document.getElementById(id);

function chip(cls, text) {
  const c = $("chip");
  c.className = "chip" + (cls ? " " + cls : "");
  c.lastElementChild.textContent = text;
}

function render(st) {
  if (!st) {
    chip("off", "در حال راه‌اندازی");
    return;
  }
  if (!st.ok) {
    chip("off", "موتور پاسخ نمی‌دهد");
    $("restart").classList.add("urgent");
    return;
  }
  $("restart").classList.remove("urgent");
  const needPerm = st.perm === "denied" || st.perm === "prompt";
  $("grant").hidden = !needPerm;
  $("toggle").hidden = needPerm;

  if (st.active) chip("rec", "در حال شنیدن");
  else if (needPerm) chip("off", "نیاز به اجازه");
  else chip("", "آماده");

  // کدام میکروفون و چقدر تقویت خودکار؛ روی هر سیستمی معلوم است چه چیزی تشخیص داده شده
  const micEl = $("mic");
  if (st.micLabel && !needPerm) {
    const gain = st.gain > 0 ? ` · بلندی خودکار ×${st.gain}` : "";
    micEl.textContent = "میکروفون: " + st.micLabel + gain;
    micEl.title = micEl.textContent;
    micEl.hidden = false;
  } else {
    micEl.hidden = true;
  }

  $("toggle").classList.toggle("active", !!st.active);
  $("toggle-text").textContent = st.active ? "توقف تایپ صوتی" : "شروع تایپ صوتی";
}

document.addEventListener("DOMContentLoaded", async () => {
  $("toggle").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ op: "toggle" }).catch(() => null);
    if (res && res.error) {
      $("note").textContent = res.error;
      $("note").hidden = false;
    } else {
      window.close();
    }
  });

  chrome.storage.local.get({ alwaysReady: false }).then((c) => { $("always").checked = c.alwaysReady; });
  $("always").addEventListener("change", (e) => chrome.storage.local.set({ alwaysReady: e.target.checked }));
  $("help").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("dictation.html") });
    window.close();
  });

  $("grant").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("dictation.html") });
    window.close();
  });

  $("restart").addEventListener("click", async () => {
    const btn = $("restart");
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "در حال راه‌اندازی دوباره…";
    chip("off", "در حال راه‌اندازی");
    const st = await chrome.runtime.sendMessage({ op: "reset-engine" }).catch(() => null);
    render(st || { ok: false });
    btn.textContent = st && st.ok ? "✓ موتور از نو راه‌اندازی شد" : "راه‌اندازی دوباره‌ی موتور";
    setTimeout(() => {
      btn.disabled = false;
      btn.textContent = "راه‌اندازی دوباره‌ی موتور";
    }, 1800);
  });

  $("trace").addEventListener("click", async () => {
    const btn = $("trace");
    btn.disabled = true;
    const r = await chrome.runtime.sendMessage({ op: "get-trace" }).catch(() => null);
    let ok = false;
    if (r && r.text) {
      try { await navigator.clipboard.writeText(r.text); ok = true; } catch {}
    }
    btn.textContent = ok ? "✓ کپی شد؛ در گفتگو بچسبانید" : "کپی نشد";
    setTimeout(() => { btn.disabled = false; btn.textContent = "کپی گزارش عیب‌یابی"; }, 2500);
  });

  render(null);
  render(await chrome.runtime.sendMessage({ op: "engine-status" }).catch(() => ({ ok: false })));
});
