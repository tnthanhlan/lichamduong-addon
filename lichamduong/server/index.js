const express = require("express");
const fs = require("fs");
const path = require("path");
const webpush = require("web-push");
const core = require("./reminders-core");

const app = express();
const PORT = process.env.PORT || 8099;
const DATA_DIR = process.env.DATA_DIR || "/data";
const DATA_FILE = path.join(DATA_DIR, "reminders.json");
const BACKUP_FILE = path.join(DATA_DIR, "reminders.backup.json");
const SUBS_FILE = path.join(DATA_DIR, "push-subscriptions.json");
const VAPID_FILE = path.join(DATA_DIR, "vapid.json");
const OPTIONS_FILE = process.env.OPTIONS_FILE || "/data/options.json";
const TICK_MS = 30 * 1000;

function readOptions() {
  try {
    return JSON.parse(fs.readFileSync(OPTIONS_FILE, "utf8"));
  } catch (e) {
    return {};
  }
}
const opt = readOptions();
const REPEAT_MINUTES = Math.min(720, Math.max(15, parseInt(process.env.REPEAT_MINUTES || opt.repeat_minutes, 10) || 60));

app.use(express.json({ limit: "1mb" }));
// Trình duyệt luôn hỏi lại file tĩnh (đặc biệt sw.js) để cập nhật bản mới ngay.
app.use(
  express.static(path.join(__dirname, "..", "public"), {
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
  })
);

// ---- Lưu trữ dữ liệu (file JSON dùng chung cho mọi thiết bị) ----

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readReminders() {
  ensureDataDir();
  try {
    if (!fs.existsSync(DATA_FILE)) return [];
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    if (!raw.trim()) return [];
    return JSON.parse(raw);
  } catch (err) {
    console.error("Lỗi đọc reminders.json, thử khôi phục từ bản sao lưu:", err.message);
    try {
      if (fs.existsSync(BACKUP_FILE)) {
        const raw = fs.readFileSync(BACKUP_FILE, "utf8");
        return JSON.parse(raw);
      }
    } catch (err2) {
      console.error("Bản sao lưu cũng lỗi:", err2.message);
    }
    return [];
  }
}

// Ghi an toàn: ghi ra file tạm rồi đổi tên (tránh hỏng file khi mất điện giữa chừng),
// đồng thời giữ 1 bản backup của trạng thái trước đó.
function writeReminders(list) {
  ensureDataDir();
  if (fs.existsSync(DATA_FILE)) {
    try {
      fs.copyFileSync(DATA_FILE, BACKUP_FILE);
    } catch (e) {}
  }
  const tmpFile = DATA_FILE + ".tmp";
  fs.writeFileSync(tmpFile, JSON.stringify(list, null, 2), "utf8");
  fs.renameSync(tmpFile, DATA_FILE);
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    console.error("Lỗi đọc", file, e.message);
    return fallback;
  }
}
function writeJsonAtomic(file, data) {
  ensureDataDir();
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

// ---- Web Push (VAPID) ----
function loadVapid() {
  let v = readJson(VAPID_FILE, null);
  if (!v || !v.publicKey || !v.privateKey) {
    v = webpush.generateVAPIDKeys();
    writeJsonAtomic(VAPID_FILE, v);
    console.log("Đã tạo khóa VAPID mới cho thông báo đẩy.");
  }
  return v;
}
const VAPID = loadVapid();
webpush.setVapidDetails(process.env.VAPID_SUBJECT || "https://lich.tnthanhlan.trade", VAPID.publicKey, VAPID.privateKey);

function readSubs() {
  const v = readJson(SUBS_FILE, []);
  return Array.isArray(v) ? v : [];
}
function writeSubs(list) {
  writeJsonAtomic(SUBS_FILE, list);
}

async function sendToAll(payload) {
  const subs = readSubs();
  if (subs.length === 0) return { sent: 0, failed: 0, removed: 0, total: 0 };
  const body = JSON.stringify(payload);
  const dead = new Set();
  let sent = 0, failed = 0;
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification(s, body, { TTL: 24 * 3600, urgency: "high" });
        sent++;
      } catch (err) {
        failed++;
        if (err && (err.statusCode === 404 || err.statusCode === 410)) dead.add(s.endpoint);
        else console.error("Gửi push lỗi:", err && (err.statusCode || err.message));
      }
    })
  );
  if (dead.size) writeSubs(subs.filter((s) => !dead.has(s.endpoint)));
  return { sent, failed, removed: dead.size, total: subs.length };
}

// ---- Bộ lập lịch chạy ngầm trên máy chủ: không cần mở ứng dụng ----
let ticking = false;
async function tick(nowMs) {
  if (ticking) return;
  ticking = true;
  try {
    const list = readReminders();
    const { changed, toPush } = core.evaluate(list, nowMs || Date.now(), { repeatMs: REPEAT_MINUTES * 60000 });
    if (changed) writeReminders(list);
    for (const { reminder, first } of toPush) {
      const d = core.describePending(reminder);
      const prefix = first ? "" : "(Nhắc lại) ";
      const res = await sendToAll({
        type: "reminder",
        id: reminder.id,
        key: reminder.pendingKey,
        tag: "rem-" + reminder.id,
        title: prefix + d.title,
        body: d.body,
      });
      console.log(`[nhắc] "${reminder.title}" lần ${reminder.pushCount}:`, JSON.stringify(res));
    }
  } catch (e) {
    console.error("Lỗi bộ lập lịch:", e);
  } finally {
    ticking = false;
  }
}

function isValidReminder(r) {
  return (
    r &&
    typeof r.title === "string" &&
    r.title.trim().length > 0 &&
    Number.isInteger(r.lunarDay) &&
    r.lunarDay >= 1 &&
    r.lunarDay <= 30 &&
    Number.isInteger(r.lunarMonth) &&
    r.lunarMonth >= 1 &&
    r.lunarMonth <= 12 &&
    typeof r.time === "string"
  );
}

// ---- API ----

app.get("/api/reminders", (req, res) => {
  res.json(readReminders());
});

app.post("/api/reminders", (req, res) => {
  const body = req.body || {};
  if (!isValidReminder(body)) {
    return res.status(400).json({ error: "Dữ liệu nhắc nhở không hợp lệ." });
  }
  const list = readReminders();
  const reminder = {
    id: Date.now() + "-" + Math.random().toString(36).slice(2, 7),
    title: body.title.trim(),
    lunarDay: body.lunarDay,
    lunarMonth: body.lunarMonth,
    time: body.time,
    repeat: !!body.repeat,
    leadDays: Number.isInteger(body.leadDays) ? body.leadDays : 0,
    targetLunarYear: body.targetLunarYear || null,
    lastNotifiedKey: "",
    createdAt: Date.now(),
    pendingKey: null,
    ackedKey: null,
  };
  list.push(reminder);
  writeReminders(list);
  res.status(201).json(reminder);
});

app.delete("/api/reminders/:id", (req, res) => {
  const list = readReminders();
  const next = list.filter((r) => r.id !== req.params.id);
  if (next.length === list.length) {
    return res.status(404).json({ error: "Không tìm thấy nhắc nhở." });
  }
  writeReminders(next);
  res.json({ ok: true });
});

// Cập nhật lastNotifiedKey sau khi 1 thiết bị đã bắn thông báo,
// để các thiết bị khác không bắn lại trùng.
app.patch("/api/reminders/:id", (req, res) => {
  const list = readReminders();
  const idx = list.findIndex((r) => r.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Không tìm thấy nhắc nhở." });
  if (typeof req.body.lastNotifiedKey === "string") {
    list[idx].lastNotifiedKey = req.body.lastNotifiedKey;
  }
  writeReminders(list);
  res.json(list[idx]);
});

// Nhập hàng loạt từ file sao lưu cũ (localStorage export) — gộp, không đè.
app.post("/api/reminders/import", (req, res) => {
  const incoming = Array.isArray(req.body) ? req.body : [];
  const valid = incoming.filter(isValidReminder);
  const list = readReminders();
  const existingIds = new Set(list.map((r) => r.id));
  let added = 0;
  valid.forEach((r) => {
    const id = r.id && !existingIds.has(r.id) ? r.id : Date.now() + "-" + Math.random().toString(36).slice(2, 7);
    existingIds.add(id);
    list.push({
      id,
      title: r.title.trim(),
      lunarDay: r.lunarDay,
      lunarMonth: r.lunarMonth,
      time: r.time,
      repeat: !!r.repeat,
      leadDays: Number.isInteger(r.leadDays) ? r.leadDays : 0,
      targetLunarYear: r.targetLunarYear || null,
      lastNotifiedKey: "",
      createdAt: Date.now(),
      pendingKey: null,
      ackedKey: null,
    });
    added++;
  });
  writeReminders(list);
  res.json({ ok: true, added });
});

// ---- Xác nhận & danh sách đang chờ xác nhận ----
app.get("/api/pending", (req, res) => {
  const out = readReminders()
    .filter((r) => r.pendingKey)
    .map((r) => ({
      id: r.id,
      title: r.title,
      key: r.pendingKey,
      lunarDay: r.lunarDay,
      lunarMonth: r.lunarMonth,
      eventMs: r.pendingEventMs,
      notifyMs: r.pendingNotifyMs,
      leadDays: r.leadDays || 0,
      pushCount: r.pushCount || 0,
    }))
    .sort((a, b) => a.notifyMs - b.notifyMs);
  res.json(out);
});

app.post("/api/reminders/:id/ack", (req, res) => {
  const list = readReminders();
  const r = core.ack(list, req.params.id);
  if (!r) return res.status(404).json({ error: "Không tìm thấy nhắc nhở." });
  writeReminders(list);
  res.json({ ok: true });
});

// ---- Đăng ký nhận thông báo đẩy của từng thiết bị ----
app.get("/api/push/key", (req, res) => res.json({ publicKey: VAPID.publicKey }));

app.post("/api/push/subscribe", (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!sub || typeof sub.endpoint !== "string" || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return res.status(400).json({ error: "Đăng ký thông báo không hợp lệ." });
  }
  const subs = readSubs().filter((s) => s.endpoint !== sub.endpoint);
  subs.push({
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    ua: String(req.body.ua || "").slice(0, 200),
    addedAt: Date.now(),
  });
  writeSubs(subs);
  res.json({ ok: true, devices: subs.length });
});

app.post("/api/push/unsubscribe", (req, res) => {
  const ep = req.body && req.body.endpoint;
  writeSubs(readSubs().filter((s) => s.endpoint !== ep));
  res.json({ ok: true });
});

app.post("/api/push/test", async (req, res) => {
  const result = await sendToAll({
    type: "test",
    tag: "lich-test",
    title: "Thử thông báo thành công",
    body: "Thiết bị này sẽ nhận nhắc nhở kể cả khi ứng dụng đóng.",
  });
  res.json(result);
});

app.get("/api/health", (req, res) => res.json({ ok: true, repeatMinutes: REPEAT_MINUTES, devices: readSubs().length }));

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Lịch Âm Dương server đang chạy ở cổng ${PORT}, dữ liệu lưu tại ${DATA_FILE}`);
    console.log(`Nhắc lặp lại mỗi ${REPEAT_MINUTES} phút cho tới khi xác nhận (không nhắc lặp 22h–06h).`);
    tick();
    setInterval(() => tick(), TICK_MS);
  });
}

module.exports = { app, tick };
