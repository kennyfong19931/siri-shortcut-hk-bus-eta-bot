import { api, db, InputFile } from 'sdk';
import { eq } from 'sdk/db';
import { favorites } from '../schema.js';
import {
  fetchRoute,
  normalizeRouteInput,
} from '../lib/hkEtaApi.js';
import {
  BOOKMARK_FILENAME,
  parseBookmarks,
  serializeBookmarks,
} from '../lib/bookmarkCodec.js';
import {
  escapeHtml,
  getUserFavorites,
  renderDirectionPicker,
  renderFavoritesList,
  renderStopPage,
  saveUserState,
} from '../lib/botViews.js';

const MAX_BOOKMARK_FILE_BYTES = 1024 * 1024; // 1 MB safety limit

export default async function (message) {
  const chatId = message?.chat?.id;
  if (!chatId) return;

  // 1. Document upload: import Siri Shortcut / Web App bookmark file (group.txt)
  if (message.document) {
    await handleBookmarkUpload(chatId, message.document);
    return;
  }

  const rawText = (message.text || '').trim();
  if (!rawText) return;

  // Normalize command (strip optional @botusername suffix)
  const [rawCmd] = rawText.split(/\s+/);
  const cmd = rawCmd.toLowerCase().split('@')[0];

  if (cmd === '/start' || cmd === '/help') {
    await handleStart(chatId);
    return;
  }

  if (cmd === '/fav' || cmd === '/favorites') {
    await handleFavorites(chatId);
    return;
  }

  if (cmd === '/export') {
    await handleExport(chatId);
    return;
  }

  // Ignore unknown slash commands cleanly
  if (rawText.startsWith('/')) {
    await api.sendMessage({
      chat_id: chatId,
      text: '未識別的指令。請直接輸入路線號碼（例如 <code>1A</code>、<code>968</code>），或使用 /fav、/export、/start。',
      parse_mode: 'HTML',
    });
    return;
  }

  // 2. Direct route number lookup
  await handleRouteLookup(chatId, rawText);
}

async function handleStart(chatId) {
  const text = [
    '🚌 <b>香港交通到站時間預報 Bot</b>',
    '',
    '支援九巴、龍運、城巴、嶼巴、專線小巴、港鐵巴士、港鐵及輕鐵。',
    '',
    '<b>使用方式：</b>',
    '• 直接輸入路線號碼查詢（例如 <code>1A</code>、<code>968</code>、<code>505</code>、<code>港鐵</code>）',
    '• /fav — 查看已收藏車站及即時到站時間',
    '• /export — 匯出收藏為 <code>group.txt</code>（與網頁版及 Siri Shortcut 互通）',
    '• 直接傳送 <code>group.txt</code> 檔案 — 同步匯入你的收藏清單',
  ].join('\n');

  await api.sendMessage({
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
  });
}

async function handleFavorites(chatId) {
  const favRows = await getUserFavorites(chatId);
  const view = renderFavoritesList(favRows);
  await api.sendMessage({
    chat_id: chatId,
    ...view,
  });
}

async function handleExport(chatId) {
  const favRows = await getUserFavorites(chatId);
  if (favRows.length === 0) {
    await api.sendMessage({
      chat_id: chatId,
      text: '你目前沒有任何收藏車站可供匯出。先查詢路線並加入收藏，或使用網頁版匯入。',
    });
    return;
  }

  const content = serializeBookmarks(favRows);
  const bytes = new TextEncoder().encode(content);
  const file = new InputFile(bytes, BOOKMARK_FILENAME, { type: 'text/plain' });

  await api.sendDocument({
    chat_id: chatId,
    document: file,
    caption: `📦 已匯出 ${favRows.length} 個收藏車站（相容網頁版及 Siri Shortcut）`,
  });
}

async function handleBookmarkUpload(chatId, document) {
  if (document.file_size && document.file_size > MAX_BOOKMARK_FILE_BYTES) {
    await api.sendMessage({
      chat_id: chatId,
      text: '❌ 檔案過大（上限 1 MB），請確認上傳的是 <code>group.txt</code> 收藏檔。',
      parse_mode: 'HTML',
    });
    return;
  }

  try {
    const bytes = await api.getFileContent(document.file_id);
    const rawText = new TextDecoder('utf-8').decode(bytes);
    const { entries, groups } = parseBookmarks(rawText);

    if (entries.length === 0) {
      await api.sendMessage({
        chat_id: chatId,
        text: '⚠️ 檔案中沒有找到任何有效車站收藏。',
      });
      return;
    }

    // Replace existing favorites for this chat to match btnBookmarkUpload behavior
    await db.delete(favorites).where(eq(favorites.chatId, chatId)).run();

    const rowsToInsert = entries.map(({ groupName, sortOrder, item }) => ({
      chatId,
      groupName,
      company: String(item.company),
      route: String(item.route ?? item.routeId),
      routeId: String(item.routeId),
      routeType: item.routeType != null ? String(item.routeType) : '',
      routeDesc: item.routeDesc != null ? String(item.routeDesc) : '',
      dir: item.dir != null ? String(item.dir) : '',
      stop: String(item.stop),
      stopName: String(item.name ?? item.stop),
      payload: item,
      sortOrder,
    }));

    // Insert in batches to stay well within SQLite parameter limits
    const BATCH_SIZE = 25;
    for (let i = 0; i < rowsToInsert.length; i += BATCH_SIZE) {
      await db.insert(favorites).values(rowsToInsert.slice(i, i + BATCH_SIZE)).run();
    }

    await api.sendMessage({
      chat_id: chatId,
      text: [
        '✅ <b>收藏同步完成！</b>',
        `📁 群組數目：${groups.length}（${escapeHtml(groups.join('、'))}）`,
        `🚏 車站數目：${entries.length}`,
        '',
        '輸入 /fav 即可即時查詢所有收藏車站的到站時間。',
      ].join('\n'),
      parse_mode: 'HTML',
    });
  } catch (err) {
    console.error('Bookmark import failed:', err);
    await api.sendMessage({
      chat_id: chatId,
      text: `❌ 無法解析收藏檔案：${escapeHtml(err?.message || '格式錯誤')}\n請確認檔案由網頁版「下載已收藏路線」匯出。`,
      parse_mode: 'HTML',
    });
  }
}

async function handleRouteLookup(chatId, rawText) {
  const normalized = normalizeRouteInput(rawText);
  if (!normalized || normalized.length > 20) {
    await api.sendMessage({
      chat_id: chatId,
      text: '請輸入有效的路線號碼（例如 <code>1A</code>、<code>968</code>、<code>E33</code>、<code>港鐵</code>）。',
      parse_mode: 'HTML',
    });
    return;
  }

  let routes;
  try {
    routes = await fetchRoute(normalized);
  } catch (err) {
    console.error('Route fetch failed:', err);
    await api.sendMessage({
      chat_id: chatId,
      text: '⚠️ 暫時無法連線至路線資料庫，請稍後再試。',
    });
    return;
  }

  if (!routes || routes.length === 0) {
    await api.sendMessage({
      chat_id: chatId,
      text: `找不到路線 <b>${escapeHtml(normalized)}</b>，請檢查路線號碼是否正確。`,
      parse_mode: 'HTML',
    });
    return;
  }

  await saveUserState(chatId, {
    routeNo: normalized,
    dirIdx: routes.length === 1 ? 0 : null,
    page: 0,
  });

  const view =
    routes.length === 1
      ? renderStopPage(routes[0], 0, 0)
      : renderDirectionPicker(normalized, routes);

  await api.sendMessage({
    chat_id: chatId,
    ...view,
  });
}
