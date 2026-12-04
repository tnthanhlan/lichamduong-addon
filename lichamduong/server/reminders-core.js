// Lõi tính toán nhắc nhở (thuần hàm, dễ kiểm thử).
// Múi giờ Việt Nam cố định UTC+7 (không dùng tzdata vì image alpine không có).
const lunar = require("../public/lunar.js");

const VN_OFFSET_MS = 7 * 3600 * 1000;
const DAY_MS = 86400000;
const DEFAULT_LOOKBACK_MS = 14 * DAY_MS; // bù nhắc nhở bị lỡ trong 14 ngày gần nhất
const QUIET_START = 22; // không nhắc lặp từ 22h...
const QUIET_END = 6; //   ...đến 06h (giờ VN)

const lunarCache = new Map();
function lunarOfDay(y, m, d) {
  const k = y * 10000 + m * 100 + d;
  let v = lunarCache.get(k);
  if (!v) {
    v = lunar.convertSolar2Lunar(d, m, y);
    if (lunarCache.size > 5000) lunarCache.clear();
    lunarCache.set(k, v);
  }
  return v;
}

function parseTime(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || ""));
  if (!m) return [8, 0];
  return [Math.min(23, +m[1]), Math.min(59, +m[2])];
}

function pad2(n) { return n < 10 ? "0" + n : "" + n; }

function vnHour(ms) { return new Date(ms + VN_OFFSET_MS).getUTCHours(); }
function isQuiet(ms) {
  const h = vnHour(ms);
  return h >= QUIET_START || h < QUIET_END;
}

// Các lần nhắc (thời điểm báo) của 1 nhắc nhở nằm trong [fromMs, toMs].
function occurrencesBetween(r, fromMs, toMs) {
  const lead = (r.leadDays || 0) * DAY_MS;
  const [hh, mm] = parseTime(r.time);
  const startIdx = Math.floor((fromMs + lead + VN_OFFSET_MS) / DAY_MS) - 1;
  const endIdx = Math.floor((toMs + lead + VN_OFFSET_MS) / DAY_MS) + 1;
  const out = [];
  for (let n = startIdx; n <= endIdx; n++) {
    const dt = new Date(n * DAY_MS);
    const y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, d = dt.getUTCDate();
    const [ld, lm, ly, leap] = lunarOfDay(y, m, d);
    if (leap) continue;
    if (ld !== r.lunarDay || lm !== r.lunarMonth) continue;
    if (!(r.repeat || !r.targetLunarYear || ly === r.targetLunarYear)) continue;
    const eventMs = n * DAY_MS - VN_OFFSET_MS + (hh * 60 + mm) * 60000;
    const notifyMs = eventMs - lead;
    if (notifyMs < fromMs || notifyMs > toMs) continue;
    out.push({ key: `${y}-${pad2(m)}-${pad2(d)}`, eventMs, notifyMs, solar: { d, m, y } });
  }
  return out;
}

// Duyệt danh sách, đặt trạng thái "đang chờ xác nhận" và quyết định cái nào cần đẩy thông báo.
// Có thay đổi trực tiếp lên các phần tử của list. Trả về { changed, toPush }.
function evaluate(list, nowMs, opts) {
  opts = opts || {};
  const repeatMs = opts.repeatMs || 60 * 60000;
  const lookbackMs = opts.lookbackMs || DEFAULT_LOOKBACK_MS;
  let changed = false;
  const toPush = [];
  for (const r of list) {
    const occ = occurrencesBetween(r, nowMs - lookbackMs, nowMs)
      .filter((o) => !r.createdAt || o.notifyMs >= r.createdAt);
    const due = occ.length ? occ[occ.length - 1] : null;
    if (due && due.key !== r.ackedKey && due.key !== r.pendingKey) {
      r.pendingKey = due.key;
      r.pendingEventMs = due.eventMs;
      r.pendingNotifyMs = due.notifyMs;
      r.lastPushAt = 0;
      r.pushCount = 0;
      changed = true;
    }
    if (r.pendingKey) {
      const first = !r.lastPushAt;
      if (first || (!isQuiet(nowMs) && nowMs - r.lastPushAt >= repeatMs)) {
        r.lastPushAt = nowMs;
        r.pushCount = (r.pushCount || 0) + 1;
        changed = true;
        toPush.push({ reminder: r, first });
      }
    }
  }
  return { changed, toPush };
}

function ack(list, id) {
  const r = list.find((x) => x.id === id);
  if (!r) return null;
  if (r.pendingKey) {
    r.ackedKey = r.pendingKey;
    r.pendingKey = null;
    r.pendingEventMs = null;
    r.pendingNotifyMs = null;
    r.lastPushAt = 0;
    r.pushCount = 0;
  }
  return r;
}

function describePending(r) {
  const ev = new Date(r.pendingEventMs + VN_OFFSET_MS);
  const dateStr = `${pad2(ev.getUTCDate())}/${pad2(ev.getUTCMonth() + 1)}/${ev.getUTCFullYear()}`;
  const lead = r.leadDays || 0;
  const body = lead > 0
    ? `Ngày âm lịch ${r.lunarDay}/${r.lunarMonth} (${dateStr}) — báo trước ${lead} ngày. Bấm "Đã xác nhận" để ngừng nhắc.`
    : `Hôm nay là ngày âm lịch ${r.lunarDay}/${r.lunarMonth} (${dateStr}). Bấm "Đã xác nhận" để ngừng nhắc.`;
  return { title: r.title, body };
}

module.exports = { occurrencesBetween, evaluate, ack, describePending, isQuiet, VN_OFFSET_MS, DAY_MS };
