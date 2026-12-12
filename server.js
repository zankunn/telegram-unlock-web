import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.join(__dirname, '.env');
const DATA_PATH = path.join(__dirname, 'data.json');

// Load .env
if (fs.existsSync(ENV_PATH)) {
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx > 0) {
      const k = trimmed.slice(0, idx).trim();
      const v = trimmed.slice(idx + 1).trim();
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

const BOT_TOKEN = process.env.BOT_TOKEN;
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const DEFAULT_SHOPEE_LINK = process.env.DEFAULT_SHOPEE_LINK || 'https://shopee.vn';
const ADMIN_ID = process.env.ADMIN_ID ? String(process.env.ADMIN_ID).trim() : '';
const GROUP_ID = process.env.GROUP_ID ? String(process.env.GROUP_ID).trim() : '';
const JSONBIN_KEY = process.env.JSONBIN_KEY ? String(process.env.JSONBIN_KEY).trim() : '';
const JSONBIN_BIN_ID = process.env.JSONBIN_BIN_ID ? String(process.env.JSONBIN_BIN_ID).trim() : '';
const SOURCE_GROUP_ID = process.env.SOURCE_GROUP_ID ? String(process.env.SOURCE_GROUP_ID).trim() : '';

if (!BOT_TOKEN) {
  console.error('Missing BOT_TOKEN in .env');
  process.exit(1);
}

const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
let BOT_USERNAME = '';

let memDb = null;

async function loadData() {
  if (memDb) return memDb;
  if (JSONBIN_KEY && JSONBIN_BIN_ID) {
    try {
      const res = await fetch(`https://api.jsonbin.io/v3/b/${JSONBIN_BIN_ID}/latest`, {
        headers: { 'X-Master-Key': JSONBIN_KEY },
      });
      const json = await res.json();
      memDb = json.record || {};
      return memDb;
    } catch (err) {
      console.error('JSONBin load error:', err.message);
    }
  }
  if (!fs.existsSync(DATA_PATH)) { memDb = {}; return memDb; }
  try {
    memDb = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
    return memDb;
  } catch {
    memDb = {};
    return memDb;
  }
}

async function saveData(data) {
  memDb = data;
  if (JSONBIN_KEY && JSONBIN_BIN_ID) {
    try {
      await fetch(`https://api.jsonbin.io/v3/b/${JSONBIN_BIN_ID}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Master-Key': JSONBIN_KEY,
        },
        body: JSON.stringify(data),
      });
      return;
    } catch (err) {
      console.error('JSONBin save error:', err.message);
    }
  }
  fs.writeFileSync(DATA_PATH, JSON.stringify(data, null, 2), 'utf8');
}

function makeId() {
  return Math.random().toString(36).slice(2, 8);
}

async function tgCall(method, body) {
  const res = await fetch(`${TG_API}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

function getGroupUrl() {
  return GROUP_ID && GROUP_ID.startsWith('@')
    ? `https://t.me/${GROUP_ID.slice(1)}`
    : 'https://t.me/dongdammoingay';
}

async function isGroupMember(userId) {
  if (!GROUP_ID) return true;
  try {
    const res = await tgCall('getChatMember', { chat_id: GROUP_ID, user_id: userId });
    if (!res.ok) return true; // Avoid blocking if bot lacks permission
    return ['creator', 'administrator', 'member', 'restricted'].includes(res.result?.status);
  } catch {
    return true;
  }
}

async function sendUnlockedFiles(chatId, item) {
  const mediaList = item.items || [{ type: item.type, fileId: item.fileId }];
  if (mediaList.length === 1) {
    const m = mediaList[0];
    if (m.type === 'video') {
      await tgCall('sendVideo', { chat_id: chatId, video: m.fileId, caption: `🎬 ${item.title}` });
    } else {
      await tgCall('sendPhoto', { chat_id: chatId, photo: m.fileId, caption: `🖼️ ${item.title}` });
    }
  } else {
    for (let i = 0; i < mediaList.length; i += 10) {
      const chunk = mediaList.slice(i, i + 10).map((m, idx) => ({
        type: m.type === 'video' ? 'video' : 'photo',
        media: m.fileId,
        ...(i === 0 && idx === 0 ? { caption: `🎬 ${item.title}` } : {}),
      }));
      await tgCall('sendMediaGroup', { chat_id: chatId, media: chunk });
    }
  }
}

// Poll Telegram updates
let offset = 0;
async function pollTelegram() {
  while (true) {
    try {
      const res = await fetch(`${TG_API}/getUpdates?offset=${offset}&timeout=25`);
      const json = await res.json();
      if (json.ok && Array.isArray(json.result)) {
        for (const update of json.result) {
          offset = update.update_id + 1;
          await handleUpdate(update);
        }
      }
    } catch (err) {
      console.error('Polling error:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

// Pending state per chat: { step: 'wait_media' | 'wait_photo' | 'wait_note' | 'wait_confirm', items: [{type, fileId}], photoFileId, title, shopeeLink, id, replyTimer }
const pending = {};

async function publishToGroup(chatId, item) {
  const db = await loadData();
  db[item.id] = {
    id: item.id,
    items: item.items,
    title: item.title,
    shopeeLink: item.shopeeLink,
    createdAt: new Date().toISOString(),
  };
  await saveData(db);

  const shareUrl = `${PUBLIC_URL}/?id=${item.id}`;
  const postCaption = `🎬 ${item.title}\n\n👉 Xem nội dung tại đây:\n${shareUrl}`;

  if (GROUP_ID) {
    const method = item.previewType === 'video' ? 'sendVideo' : 'sendPhoto';
    const payload = {
      chat_id: GROUP_ID,
      caption: postCaption,
    };
    if (item.previewType === 'video') payload.video = item.previewFileId;
    else payload.photo = item.previewFileId;

    const res = await tgCall(method, payload);
    if (res.ok) {
      await tgCall('sendMessage', { chat_id: chatId, text: '✅ Đã đăng bài lên nhóm thành công!' });
    } else {
      await tgCall('sendMessage', { chat_id: chatId, text: `❌ Lỗi đăng lên nhóm: ${res.description || 'Kiểm tra lại GROUP_ID và quyền Admin của bot'}` });
    }
  } else {
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: `✅ Đã lưu video (ID: ${item.id})!\n⚠️ Chưa cấu hình GROUP_ID trong .env nên bot chưa tự đăng lên nhóm.\n\n🔗 Link web: ${shareUrl}`,
    });
  }
}

// Auto-post buffer for SOURCE_GROUP_ID
const sourceBuffer = {};

async function handleSourcePost(msg) {
  const srcChatId = String(msg.chat.id);
  const srcUsername = msg.chat.username ? `@${msg.chat.username}` : '';
  if (!SOURCE_GROUP_ID || (srcChatId !== SOURCE_GROUP_ID && srcUsername.toLowerCase() !== SOURCE_GROUP_ID.toLowerCase())) {
    return false;
  }
  if (!msg.video && !(msg.photo && msg.photo.length > 0)) return true;

  const mediaType = msg.video ? 'video' : 'photo';
  const mediaFileId = msg.video ? msg.video.file_id : msg.photo[msg.photo.length - 1].file_id;
  const duration = msg.video ? (msg.video.duration || 999999) : 0;

  if (!sourceBuffer[srcChatId]) {
    sourceBuffer[srcChatId] = { items: [], timer: null };
  }
  sourceBuffer[srcChatId].items.push({ type: mediaType, fileId: mediaFileId, duration });

  if (sourceBuffer[srcChatId].timer) clearTimeout(sourceBuffer[srcChatId].timer);
  sourceBuffer[srcChatId].timer = setTimeout(async () => {
    const buf = sourceBuffer[srcChatId];
    delete sourceBuffer[srcChatId];
    if (!buf || buf.items.length === 0) return;

    const firstPhoto = buf.items.find((x) => x.type === 'photo');
    const shortestVideo = buf.items
      .filter((x) => x.type === 'video')
      .sort((a, b) => (a.duration || 999999) - (b.duration || 999999))[0];
    const preview = firstPhoto || shortestVideo || buf.items[0];
    const vCount = buf.items.filter((x) => x.type === 'video').length;
    const pCount = buf.items.filter((x) => x.type === 'photo').length;
    const parts = [];
    if (vCount > 0) parts.push(`${vCount} video`);
    if (pCount > 0) parts.push(`${pCount} ảnh`);

    const item = {
      id: makeId(),
      items: buf.items,
      title: `Gồm ${parts.join(', ')}`,
      shopeeLink: DEFAULT_SHOPEE_LINK,
      previewType: preview.type,
      previewFileId: preview.fileId,
    };

    const db = await loadData();
    if (!Array.isArray(db._queue)) db._queue = [];
    db._queue.push(item);
    await saveData(db);

    if (ADMIN_ID) {
      await tgCall('sendMessage', {
        chat_id: ADMIN_ID,
        text: `📥 Đã lưu bài mới từ kho vào hàng đợi 21:00 (hiện có **${db._queue.length} bài** đang chờ).`,
        parse_mode: 'Markdown',
      });
    }
  }, 1500);

  return true;
}

async function runDailySchedule() {
  const vnNow = new Date(Date.now() + 7 * 3600 * 1000);
  const hour = vnNow.getUTCHours();
  const minute = vnNow.getUTCMinutes();
  const today = vnNow.toISOString().slice(0, 10);

  if (hour !== 21 || minute !== 0) return;

  const db = await loadData();
  if (db._lastQueueDate === today) return;
  if (!Array.isArray(db._queue) || db._queue.length === 0) return;

  db._lastQueueDate = today;
  const toPost = db._queue.splice(0, 3);
  await saveData(db);

  for (const item of toPost) {
    await publishToGroup(ADMIN_ID || GROUP_ID, item);
  }
}

async function handleUpdate(update) {
  // Handle inline button callback
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message.chat.id;
    const userId = String(cb.from.id);

    // Public callback: verify user joined the group before sending files
    if (cb.data.startsWith('check_join_')) {
      const id = cb.data.replace('check_join_', '').trim();
      const joined = await isGroupMember(cb.from.id);
      if (!joined) {
        await tgCall('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: '❌ Bạn chưa tham gia kênh! Hãy bấm "Tham gia kênh ngay" trước nhé.',
          show_alert: true,
        });
        return;
      }
      const db = await loadData();
      const item = db[id];
      if (!item) {
        await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: '❌ Nội dung không tồn tại.' });
        return;
      }
      await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: '✅ Đang gửi file...' });
      await sendUnlockedFiles(chatId, item);
      return;
    }

    if (ADMIN_ID && userId !== ADMIN_ID) return;

    const state = pending[chatId];
    if (cb.data === 'done_media' && state && state.step === 'wait_media') {
      state.step = 'wait_photo';
      await tgCall('answerCallbackQuery', { callback_query_id: cb.id });
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `📦 Đã chốt **${state.items.length} file**.\n\n👉 Giờ bạn hãy gửi **ảnh/video minh họa** cho bài đăng này.`,
        parse_mode: 'Markdown',
      });
    } else if (cb.data === 'quick_post' && state && state.step === 'wait_media') {
      delete pending[chatId];
      const firstPhoto = state.items.find((x) => x.type === 'photo');
      const shortestVideo = state.items
        .filter((x) => x.type === 'video')
        .sort((a, b) => (a.duration || 999999) - (b.duration || 999999))[0];
      const preview = firstPhoto || shortestVideo || state.items[0];
      const vCount = state.items.filter((x) => x.type === 'video').length;
      const pCount = state.items.filter((x) => x.type === 'photo').length;
      const parts = [];
      if (vCount > 0) parts.push(`${vCount} video`);
      if (pCount > 0) parts.push(`${pCount} ảnh`);
      state.title = `Gồm ${parts.join(', ')}`;
      state.previewType = preview.type;
      state.previewFileId = preview.fileId;
      state.id = makeId();
      await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: 'Đang đăng nhanh...' });
      await publishToGroup(chatId, state);
    } else if (cb.data === 'confirm_post' && state && state.step === 'wait_confirm') {
      delete pending[chatId];
      await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: 'Đang đăng...' });
      await publishToGroup(chatId, state);
    } else if (cb.data === 'cancel_post') {
      delete pending[chatId];
      await tgCall('answerCallbackQuery', { callback_query_id: cb.id, text: 'Đã hủy' });
      await tgCall('sendMessage', { chat_id: chatId, text: '🗑️ Đã hủy bài đăng.' });
    }
    return;
  }

  const msg = update.message || update.channel_post;
  if (!msg) return;
  if (await handleSourcePost(msg)) return;
  if (!update.message) return;
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);

  // Public /start get_<id> deep link: require joining group, then send unlocked media
  if (msg.text && msg.text.startsWith('/start get_')) {
    const id = msg.text.replace('/start get_', '').trim();
    const db = await loadData();
    const item = db[id];
    if (!item) {
      await tgCall('sendMessage', { chat_id: chatId, text: '❌ Không tìm thấy nội dung hoặc link đã hết hạn.' });
      return;
    }
    const joined = await isGroupMember(msg.from.id);
    if (!joined) {
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: '🔒 Bạn cần **tham gia kênh** trước khi nhận file nhé!',
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '👉 Tham gia kênh ngay', url: getGroupUrl() }],
            [{ text: '✅ Đã tham gia → Nhận file', callback_data: `check_join_${id}` }],
          ],
        },
      });
      return;
    }
    await sendUnlockedFiles(chatId, item);
    return;
  }

  // Lock to ADMIN_ID if configured: welcome regular users and send group link
  if (ADMIN_ID && userId !== ADMIN_ID) {
    const groupUrl = GROUP_ID && GROUP_ID.startsWith('@')
      ? `https://t.me/${GROUP_ID.slice(1)}`
      : 'https://t.me/dongdammoingay';
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: '👋 Chào mừng bạn! Tham gia kênh/nhóm bên dưới để xem các nội dung mới nhất nhé:',
      reply_markup: {
        inline_keyboard: [[{ text: '👉 Tham gia nhóm ngay', url: groupUrl }]],
      },
    });
    return;
  }

  // Allow /cancel or /start to reset any stuck state
  if (msg.text && (msg.text.trim() === '/cancel' || msg.text.trim() === '/start')) {
    if (pending[chatId]?.replyTimer) clearTimeout(pending[chatId].replyTimer);
    delete pending[chatId];
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: '🔄 Đã làm mới! Gửi **ảnh hoặc video** để bắt đầu tạo bài đăng mới nhé.',
      parse_mode: 'Markdown',
    });
    return;
  }

  // Admin command: check queued posts for 21:00
  if (msg.text && msg.text.trim() === '/queue') {
    const db = await loadData();
    const count = Array.isArray(db._queue) ? db._queue.length : 0;
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: `🕒 Hiện có **${count} bài** đang chờ trong hàng đợi (tự đăng 3 bài mỗi tối lúc **21:00**).`,
      parse_mode: 'Markdown',
    });
    return;
  }

  const state = pending[chatId];

  // Step 1: Collect multiple videos/photos until user says "xong" or clicks button
  if ((!state || state.step === 'wait_media') && (msg.video || (msg.photo && msg.photo.length > 0))) {
    const mediaType = msg.video ? 'video' : 'photo';
    const mediaFileId = msg.video ? msg.video.file_id : msg.photo[msg.photo.length - 1].file_id;
    const duration = msg.video ? (msg.video.duration || 999999) : 0;
    const tooBig = msg.video && msg.video.file_size && msg.video.file_size > 20 * 1024 * 1024;
    const caption = msg.caption || '';
    const urlMatch = caption.match(/https?:\/\/\S+/);

    if (!state) {
      pending[chatId] = {
        step: 'wait_media',
        items: [{ type: mediaType, fileId: mediaFileId, duration }],
        title: caption.replace(/https?:\/\/\S+/g, '').trim() || 'Nội dung mới',
        shopeeLink: urlMatch ? urlMatch[0] : DEFAULT_SHOPEE_LINK,
        hasBigVideo: tooBig,
      };
    } else {
      state.items.push({ type: mediaType, fileId: mediaFileId, duration });
      if (tooBig) state.hasBigVideo = true;
      if (urlMatch) state.shopeeLink = urlMatch[0];
    }

    if (pending[chatId].replyTimer) clearTimeout(pending[chatId].replyTimer);
    pending[chatId].replyTimer = setTimeout(async () => {
      const s = pending[chatId];
      if (!s || s.step !== 'wait_media') return;
      const warn = s.hasBigVideo
        ? '\n\n⚠️ *Lưu ý:* Có video >20MB nên sẽ không phát trực tiếp trên web được (nhưng khách vẫn bấm "Nhận file qua Telegram" để xem bình thường).'
        : '';
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `✅ Đã thêm (tổng: **${s.items.length} file**).${warn}\nGửi tiếp ảnh/video nếu muốn, hoặc bấm nút bên dưới:`,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '⚡ Đăng nhanh luôn', callback_data: 'quick_post' }],
            [{ text: '➡️ Xong, gửi ảnh minh họa', callback_data: 'done_media' }],
          ],
        },
      });
    }, 1200);
    return;
  }

  // Allow typing "xong" to finish Step 1
  if (state && state.step === 'wait_media' && msg.text && msg.text.trim().toLowerCase() === 'xong') {
    state.step = 'wait_photo';
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: `📦 Đã chốt **${state.items.length} file**.\n\n👉 Giờ bạn hãy gửi **ảnh minh họa** cho bài đăng này.`,
      parse_mode: 'Markdown',
    });
    return;
  }

  // Step 2: Receive thumbnail photo OR video -> ask for optional message
  if (state && state.step === 'wait_photo' && (msg.video || (msg.photo && msg.photo.length > 0))) {
    state.previewType = msg.video ? 'video' : 'photo';
    state.previewFileId = msg.video ? msg.video.file_id : msg.photo[msg.photo.length - 1].file_id;
    state.step = 'wait_note';

    await tgCall('sendMessage', {
      chat_id: chatId,
      text: `${state.previewType === 'video' ? '🎬 Đã nhận video minh họa!' : '🖼️ Đã nhận ảnh minh họa!'}\n\n✍️ Giờ bạn hãy nhắn **lời nhắn / mô tả** cho bài đăng (hoặc gõ \`skip\` để bỏ qua).`,
      parse_mode: 'Markdown',
    });
    return;
  }

  // Step 3: Receive optional message/note -> show preview
  if (state && state.step === 'wait_note' && msg.text) {
    const txt = msg.text.trim();
    if (txt.toLowerCase() !== 'skip') {
      state.title = txt;
    }
    const id = makeId();
    state.step = 'wait_confirm';
    state.id = id;

    const shareUrl = `${PUBLIC_URL}/?id=${id}`;
    const previewMethod = state.previewType === 'video' ? 'sendVideo' : 'sendPhoto';
    const previewPayload = {
      chat_id: chatId,
      caption: `📋 **MẪU CHUẨN XEM TRƯỚC**\n\n💬 ${state.title}\n🔗 Link xem: ${shareUrl}\n\nNhắn **oke** hoặc bấm nút bên dưới để đăng lên nhóm:`,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Đăng lên nhóm', callback_data: 'confirm_post' },
            { text: '❌ Hủy', callback_data: 'cancel_post' },
          ],
        ],
      },
    };
    if (state.previewType === 'video') previewPayload.video = state.previewFileId;
    else previewPayload.photo = state.previewFileId;

    await tgCall(previewMethod, previewPayload);
    return;
  }

  // Step 3: Text confirmation ("oke" / "ok")
  if (msg.text) {
    const textLower = msg.text.trim().toLowerCase();
    const state = pending[chatId];
    if (state && state.step === 'wait_confirm' && (textLower === 'oke' || textLower === 'ok')) {
      delete pending[chatId];
      await publishToGroup(chatId, state);
      return;
    }

    await tgCall('sendMessage', {
      chat_id: chatId,
      text: '👋 Gửi **video** (kèm tiêu đề/link Shopee nếu có) để bắt đầu tạo bài đăng mới nhé!',
      parse_mode: 'Markdown',
    });
  }
}

function renderHtml(item) {
  if (!item) {
    return `<!DOCTYPE html><html lang="vi"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Không tìm thấy</title>
    <style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;padding:20px;text-align:center;}.box{background:#fff;padding:32px 24px;border-radius:20px;border:1px solid #e2e8f0;max-width:380px;width:100%;box-shadow:0 4px 24px rgba(15,23,42,0.04);}h2{margin:0 0 8px;font-size:18px;}p{margin:0;color:#64748b;font-size:14px;}</style></head>
    <body><div class="box"><h2>Không tìm thấy nội dung</h2><p>Link không hợp lệ hoặc nội dung đã bị xóa.</p></div></body></html>`;
  }

  const safeTitle = item.title.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <style>
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    body { margin: 0; padding: 20px; background: #f8fafc; color: #0f172a; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
    .card { width: 100%; max-width: 400px; background: #ffffff; border-radius: 24px; padding: 28px 24px; border: 1px solid #e2e8f0; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.05); }
    .pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; border-radius: 999px; background: #f1f5f9; color: #475569; font-size: 12px; font-weight: 600; margin-bottom: 14px; }
    h2 { margin: 0 0 8px; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; color: #0f172a; }
    p { margin: 0 0 20px; color: #64748b; font-size: 14px; line-height: 1.55; }
    .btn { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; padding: 14px 18px; border: none; border-radius: 14px; background: #ee4d2d; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; text-align: center; text-decoration: none; transition: transform 0.15s ease, background 0.15s ease; }
    .btn:active { transform: scale(0.98); }
    .btn:hover { background: #d73211; }
    .btn-tg { margin-top: 12px; background: #0f172a; }
    .btn-tg:hover { background: #1e293b; }
    .media-wrap { display: none; margin-top: 8px; animation: fadeIn 0.25s ease; }
    @keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
    .media-wrap img, .media-wrap video { width: 100%; border-radius: 16px; background: #000; display: block; border: 1px solid #e2e8f0; }
    .badge { display: inline-flex; align-items: center; gap: 6px; margin-bottom: 12px; padding: 5px 12px; border-radius: 999px; background: #ecfdf5; color: #059669; font-size: 12px; font-weight: 600; border: 1px solid #a7f3d0; }
    .loader { padding: 32px 16px; text-align: center; color: #64748b; font-size: 13px; background: #f8fafc; border-radius: 14px; border: 1px dashed #cbd5e1; margin-bottom: 8px; }
    .footer { margin-top: 18px; text-align: center; font-size: 12px; color: #94a3b8; }
  </style>
</head>
<body>
  <div class="card">
    <div id="lock-pill" class="pill">🔒 Nội dung đang khóa</div>
    <h2>${safeTitle}</h2>
    <p id="desc">Mở ưu đãi Shopee bên dưới để xem ngay nội dung đầy đủ.</p>
    <a id="unlock-btn" class="btn" href="${item.shopeeLink}" target="_blank" rel="noopener">Mở Shopee để xem ngay</a>
    <div id="media-wrap" class="media-wrap">
      <div class="badge">✓ Đã mở khóa</div>
      <div id="media-container"></div>
      ${BOT_USERNAME ? `<a class="btn btn-tg" href="https://t.me/${BOT_USERNAME}?start=get_${item.id}" target="_blank" rel="noopener">Nhận file qua Telegram</a>` : ''}
      <button id="copy-btn" class="btn" style="margin-top:8px;background:#f1f5f9;color:#0f172a;border:1px solid #e2e8f0;" type="button">🔗 Sao chép link chia sẻ</button>
    </div>
    <div class="footer">Nhanh chóng · An toàn · Miễn phí</div>
  </div>
  <script>
    const key = 'unlocked_${item.id}';
    const btn = document.getElementById('unlock-btn');
    const wrap = document.getElementById('media-wrap');
    const desc = document.getElementById('desc');
    const container = document.getElementById('media-container');

    function showMedia() {
      btn.style.display = 'none';
      desc.style.display = 'none';
      const pill = document.getElementById('lock-pill');
      if (pill) pill.style.display = 'none';
      wrap.style.display = 'block';
      container.innerHTML = '<div id="loader" class="loader">⏳ Đang tải nội dung...</div>';
      const items = ${JSON.stringify(item.items || [{ type: item.type, fileId: item.fileId }])};
      let loaded = 0;
      const doneOne = () => {
        loaded++;
        if (loaded >= 1) { const l = document.getElementById('loader'); if (l) l.remove(); }
      };
      items.forEach((m, idx) => {
        const src = '/api/media/${item.id}/' + idx;
        if (m.type === 'video') {
          const v = document.createElement('video');
          v.controls = true; v.playsInline = true;
          if (idx === 0) v.autoplay = true;
          v.style.marginBottom = '10px';
          v.src = src;
          v.onloadeddata = doneOne;
          container.appendChild(v);
        } else {
          const img = document.createElement('img');
          img.alt = 'Media';
          img.style.marginBottom = '10px';
          img.src = src;
          img.onload = doneOne;
          container.appendChild(img);
        }
      });
    }

    btn.addEventListener('click', () => {
      setTimeout(showMedia, 300);
    });

    const copyBtn = document.getElementById('copy-btn');
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(window.location.href);
          copyBtn.textContent = '✓ Đã sao chép link!';
          setTimeout(() => { copyBtn.textContent = '🔗 Sao chép link chia sẻ'; }, 2000);
        } catch {}
      });
    }
  </script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/') {
    const id = url.searchParams.get('id');
    const db = await loadData();
    const item = id ? db[id] : null;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderHtml(item));
    return;
  }

  if (url.pathname.startsWith('/api/media/')) {
    const parts = url.pathname.replace('/api/media/', '').split('/');
    const id = parts[0];
    const idx = Number(parts[1] || 0);
    const db = await loadData();
    const item = db[id];
    const mediaList = item ? (item.items || [{ type: item.type, fileId: item.fileId }]) : [];
    const media = mediaList[idx];
    if (!media) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    try {
      const fileInfo = await (await fetch(`${TG_API}/getFile?file_id=${encodeURIComponent(media.fileId)}`)).json();
      if (!fileInfo.ok) {
        res.writeHead(502);
        res.end('Telegram file error');
        return;
      }
      const fileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${fileInfo.result.file_path}`;
      const fetchHeaders = {};
      if (req.headers.range) fetchHeaders.Range = req.headers.range;
      const tgRes = await fetch(fileUrl, { headers: fetchHeaders });

      const respHeaders = {
        'Content-Type': media.type === 'video' ? 'video/mp4' : 'image/jpeg',
        'Accept-Ranges': 'bytes',
      };
      const contentLength = tgRes.headers.get('content-length');
      const contentRange = tgRes.headers.get('content-range');
      if (contentLength) respHeaders['Content-Length'] = contentLength;
      if (contentRange) respHeaders['Content-Range'] = contentRange;

      res.writeHead(tgRes.status === 206 ? 206 : 200, respHeaders);
      const buf = Buffer.from(await tgRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.writeHead(500);
      res.end('Server error');
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, async () => {
  console.log(`Server running at ${PUBLIC_URL}`);
  try {
    const me = await (await fetch(`${TG_API}/getMe`)).json();
    if (me.ok && me.result?.username) {
      BOT_USERNAME = me.result.username;
      console.log(`Bot username: @${BOT_USERNAME}`);
    }
  } catch {}
  pollTelegram();
  setInterval(() => {
    runDailySchedule().catch((e) => console.error('Schedule error:', e.message));
  }, 30000);
});
