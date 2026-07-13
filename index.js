export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(forwardNewMessages(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/test') {
      await forwardNewMessages(env);
      return new Response('Forwarding completed.', { status: 200 });
    }
    if (url.pathname === '/reset') {
      await saveLastUpdateId(env.DB, 0);
      return new Response('Update ID reset to 0. Run /test to fetch all messages.', { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  }
};

// ==================== Main Logic ====================
async function forwardNewMessages(env) {
  const TELEGRAM_TOKEN = env.TELEGRAM_BOT_TOKEN;
  const BALE_TOKEN = env.BALE_BOT_TOKEN;
  const TELEGRAM_CHANNEL = env.TELEGRAM_CHANNEL_ID;
  const BALE_CHANNEL = env.BALE_CHANNEL_ID;

  let lastUpdateId = await getLastUpdateId(env.DB);
  const updates = await getTelegramUpdates(TELEGRAM_TOKEN, lastUpdateId);
  if (!updates || updates.length === 0) return;

  for (const update of updates) {
    // پشتیبانی از message و channel_post
    const message = update.message || update.channel_post;
    if (!message || !message.chat) continue;

    const chat = message.chat;
    const chatId = chat.id;
    const chatUsername = chat.username ? `@${chat.username}` : null;

    if (chatId != TELEGRAM_CHANNEL && chatUsername !== TELEGRAM_CHANNEL) continue;

    await forwardMessage(message, env);

    lastUpdateId = update.update_id;
  }

  if (lastUpdateId) {
    await saveLastUpdateId(env.DB, lastUpdateId + 1);
  }
}

// ==================== Message Forwarding ====================
async function forwardMessage(message, env) {
  try {
    // ۱. پیام متنی ساده
    if (message.text && !message.photo && !message.video && !message.document && !message.audio && !message.animation) {
      await sendTextToBale(message.text, message.entities, env);
      return;
    }

    // ۲. انواع مدیا
    let fileId, fileName, fileSize, mediaType, caption = message.caption || '';

    if (message.photo) {
      const photo = message.photo[message.photo.length - 1];
      fileId = photo.file_id;
      fileName = `photo_${Date.now()}.jpg`;
      fileSize = photo.file_size;
      mediaType = 'photo';
    } else if (message.video) {
      fileId = message.video.file_id;
      fileName = message.video.file_name || `video_${Date.now()}.mp4`;
      fileSize = message.video.file_size;
      mediaType = 'video';
    } else if (message.audio) {
      fileId = message.audio.file_id;
      fileName = message.audio.file_name || `audio_${Date.now()}.mp3`;
      fileSize = message.audio.file_size;
      mediaType = 'audio';
    } else if (message.document) {
      fileId = message.document.file_id;
      fileName = message.document.file_name || 'file';
      fileSize = message.document.file_size;
      mediaType = 'document';
    } else if (message.animation) {
      fileId = message.animation.file_id;
      fileName = message.animation.file_name || `animation_${Date.now()}.mp4`;
      fileSize = message.animation.file_size;
      mediaType = 'animation';
    } else {
      // سایر انواع: استیکر، ویس، video_note و ... (ارسال به عنوان document)
      const anyFile = message.sticker || message.voice || message.video_note || message.document;
      if (!anyFile) return;
      fileId = anyFile.file_id;
      fileName = anyFile.file_name || 'file';
      fileSize = anyFile.file_size || 0;
      mediaType = 'document';
    }

    // ارسال با توجه به حجم فایل
    if (fileSize > 20 * 1024 * 1024) {
      // فایل‌های بزرگتر از 20MB: آپلود به هاست رایگان و ارسال لینک
      await sendFileViaFreeHost(fileId, fileName, fileSize, caption, env);
    } else {
      // فایل‌های کوچکتر از 20MB: ارسال مستقیم باuffer
      await sendFileAsBuffer(fileId, fileName, mediaType, caption, env);
    }
  } catch (error) {
    console.error('❌ Failed to forward message:', error);
  }
}

// ==================== Send Text ====================
async function sendTextToBale(text, entities, env) {
  const BALE_TOKEN = env.BALE_BOT_TOKEN;
  const BALE_CHANNEL = env.BALE_CHANNEL_ID;
  let finalText = text;
  if (entities && entities.length > 0) {
    finalText = applyEntitiesToHTML(text, entities);
  }

  await fetch(`https://tapi.bale.ai/bot${BALE_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: BALE_CHANNEL,
      text: finalText,
      parse_mode: 'HTML'
    })
  });
}

function applyEntitiesToHTML(text, entities) {
  // Escape اولیه کاراکترهای HTML
  const escapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
  let html = text.replace(/[&<>]/g, c => escapes[c]);

  // برای جلوگیری از به‌هم‌ریختگی offsetها، از آخر به اول اعمال می‌کنیم
  const sorted = [...entities].sort((a, b) => b.offset - a.offset);
  for (const e of sorted) {
    const start = e.offset;
    const end = start + e.length;
    const before = html.slice(0, start);
    const inner = html.slice(start, end);
    const after = html.slice(end);
    let tagged;
    switch (e.type) {
      case 'bold': tagged = `<b>${inner}</b>`; break;
      case 'italic': tagged = `<i>${inner}</i>`; break;
      case 'underline': tagged = `<u>${inner}</u>`; break;
      case 'strikethrough': tagged = `<s>${inner}</s>`; break;
      case 'code': tagged = `<code>${inner}</code>`; break;
      case 'pre': tagged = `<pre>${inner}</pre>`; break;
      case 'text_link': tagged = `<a href="${e.url}">${inner}</a>`; break;
      default: tagged = inner;
    }
    html = before + tagged + after;
  }
  return html;
}

// ==================== File Transfer (Buffer) ====================
async function sendFileAsBuffer(fileId, fileName, mediaType, caption, env) {
  const TELEGRAM_TOKEN = env.TELEGRAM_BOT_TOKEN;
  const BALE_TOKEN = env.BALE_BOT_TOKEN;
  const BALE_CHANNEL = env.BALE_CHANNEL_ID;

  const file = await getFile(fileId, TELEGRAM_TOKEN);
  const fileBuffer = await downloadFile(file.file_path, TELEGRAM_TOKEN);

  const formData = new FormData();
  formData.append('chat_id', BALE_CHANNEL);
  formData.append(getMediaField(mediaType), new Blob([fileBuffer]), fileName);
  if (caption) {
    formData.append('caption', caption);
    formData.append('parse_mode', 'HTML');
  }
  if (mediaType === 'video' || mediaType === 'animation') {
    formData.append('supports_streaming', 'true');
  }

  const method = getBaleMethod(mediaType);
  const response = await fetch(`https://tapi.bale.ai/bot${BALE_TOKEN}/${method}`, {
    method: 'POST',
    body: formData
  });
  const result = await response.json();
  if (!result.ok) throw new Error(`Bale API error: ${result.description}`);
  console.log(`✅ ${fileName} sent directly`);
}

// ==================== File Transfer (Free Host) ====================
async function sendFileViaFreeHost(fileId, fileName, fileSize, caption, env) {
  const TELEGRAM_TOKEN = env.TELEGRAM_BOT_TOKEN;
  const BALE_TOKEN = env.BALE_BOT_TOKEN;
  const BALE_CHANNEL = env.BALE_CHANNEL_ID;

  try {
    const file = await getFile(fileId, TELEGRAM_TOKEN);
    const fileBuffer = await downloadFile(file.file_path, TELEGRAM_TOKEN);

    // آپلود به 0x0.st (هاست رایگان)
    const formData = new FormData();
    formData.append('file', new Blob([fileBuffer], { type: getContentType(fileName) }), fileName);

    const uploadRes = await fetch('https://0x0.st', {
      method: 'POST',
      body: formData
    });

    if (!uploadRes.ok) throw new Error(`Upload failed: ${uploadRes.status}`);
    const fileUrl = await uploadRes.text();
    console.log(`✅ Uploaded to free host: ${fileUrl}`);

    // ارسال لینک به بله
    let text = `📎 <b>${fileName}</b>\n📦 حجم: ${formatSize(fileSize)}\n\n🔗 <a href="${fileUrl.trim()}">دانلود فایل</a>`;
    if (caption) text = `📝 ${caption}\n\n${text}`;

    await fetch(`https://tapi.bale.ai/bot${BALE_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: BALE_CHANNEL,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    console.log(`✅ Sent link to Bale`);
  } catch (error) {
    console.error(`❌ Free host failed:`, error);
    await sendFileAsLink(fileId, fileName, fileSize, caption, env);
  }
}

// ==================== Fallback Link ====================
async function sendFileAsLink(fileId, fileName, fileSize, caption, env) {
  const TELEGRAM_TOKEN = env.TELEGRAM_BOT_TOKEN;
  const BALE_TOKEN = env.BALE_BOT_TOKEN;
  const BALE_CHANNEL = env.BALE_CHANNEL_ID;

  const file = await getFile(fileId, TELEGRAM_TOKEN);
  const fileUrl = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${file.file_path}`;
  const expiryText = new Date(Date.now() + 3600000).toLocaleTimeString('fa-IR');

  let text = `📎 <b>${fileName}</b>\n📦 حجم: ${formatSize(fileSize)}\n⏳ لینک تا ${expiryText} معتبر است\n\n🔗 <a href="${fileUrl}">دانلود فایل از تلگرام</a>\n\n⚠️ ارسال مستقیم با مشکل مواجه شد`;
  if (caption) text = `📝 ${caption}\n\n${text}`;

  await fetch(`https://tapi.bale.ai/bot${BALE_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: BALE_CHANNEL,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    })
  });
}

// ==================== Telegram API ====================
async function getTelegramUpdates(token, offset) {
  const allowed = JSON.stringify(["channel_post", "message"]);
  const url = `https://api.telegram.org/bot${token}/getUpdates?timeout=10&allowed_updates=${allowed}${offset ? `&offset=${offset}` : ''}`;
  const res = await fetch(url);
  const data = await res.json();
  return data.ok ? data.result : [];
}

async function getFile(fileId, token) {
  const res = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.description);
  return data.result;
}

async function downloadFile(filePath, token) {
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
  if (!res.ok) throw new Error(`Download failed: ${res.status}`);
  return res.arrayBuffer();
}

// ==================== D1 Database ====================
async function getLastUpdateId(db) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('last_update_id').first();
  return row ? parseInt(row.value) : 0;
}

async function saveLastUpdateId(db, updateId) {
  await db.prepare(
    `INSERT INTO settings (key, value) VALUES ('last_update_id', ?) ON CONFLICT(key) DO UPDATE SET value = ?`
  ).bind(updateId.toString(), updateId.toString()).run();
}

// ==================== Helpers ====================
function getMediaField(mediaType) {
  return {
    photo: 'photo',
    video: 'video',
    audio: 'audio',
    document: 'document',
    animation: 'animation'
  }[mediaType] || 'document';
}

function getBaleMethod(mediaType) {
  return {
    photo: 'sendPhoto',
    video: 'sendVideo',
    audio: 'sendAudio',
    document: 'sendDocument',
    animation: 'sendAnimation'
  }[mediaType] || 'sendDocument';
}

function getContentType(fileName) {
  const ext = fileName.split('.').pop().toLowerCase();
  const types = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    mp4: 'video/mp4', avi: 'video/x-msvideo', mkv: 'video/x-matroska',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
    pdf: 'application/pdf', zip: 'application/zip', rar: 'application/x-rar-compressed',
    txt: 'text/plain', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  };
  return types[ext] || 'application/octet-stream';
}

function formatSize(bytes) {
  if (!bytes) return 'نامشخص';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}
