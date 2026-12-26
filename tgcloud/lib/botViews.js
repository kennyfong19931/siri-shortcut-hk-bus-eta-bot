import { db } from 'sdk';
import { eq, asc, sql } from 'sdk/db';
import { favorites, userState } from '../schema.js';
import {
  fetchSingleEta,
  fetchEtaBatch,
  formatRouteDirection,
  formatDirectionButton,
  formatEtaLines,
  formatHkTime,
  getCompanyName,
} from './hkEtaApi.js';
import { isSameBookmarkStop, DEFAULT_GROUP_NAME } from './bookmarkCodec.js';

export const STOPS_PER_PAGE = 8;

export async function getUserState(chatId) {
  const row = await db.select().from(userState).where(eq(userState.chatId, chatId)).get();
  return row?.state ?? null;
}

export async function saveUserState(chatId, state) {
  await db
    .insert(userState)
    .values({ chatId, state })
    .onConflictDoUpdate({
      target: userState.chatId,
      set: {
        state,
        updatedAt: sql`(unixepoch())`,
      },
    })
    .run();
}

export async function getUserFavorites(chatId) {
  return db
    .select()
    .from(favorites)
    .where(eq(favorites.chatId, chatId))
    .orderBy(asc(favorites.groupName), asc(favorites.sortOrder), asc(favorites.id))
    .all();
}

/**
 * Build the stop candidate object from a route entry and a stop entry.
 */
export function buildStopItem(routeObj, stopObj, dirOverride) {
  const dir = dirOverride ?? routeObj.dir ?? '';
  const routeDesc =
    routeObj.company === 'mtr_hr'
      ? `${routeObj.orig} ↔ ${routeObj.dest}`
      : `往 ${routeObj.dest}`;

  return {
    company: routeObj.company,
    route: routeObj.route,
    routeId: routeObj.routeId,
    routeType: routeObj.routeType ?? '',
    routeDesc,
    dir,
    stop: String(stopObj.id),
    name: stopObj.name,
  };
}

/**
 * Build direction picker message text + inline keyboard.
 */
export function renderDirectionPicker(routeNo, routes) {
  const lines = [
    `🚌 路線 <b>${escapeHtml(routeNo)}</b>（找到 ${routes.length} 個方向 / 班次）`,
    '請選擇方向：',
  ];

  const keyboard = routes.map((r, idx) => [
    {
      text: formatDirectionButton(r),
      callback_data: `d:${idx}`,
    },
  ]);

  return {
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  };
}

/**
 * Build paginated stop list message text + inline keyboard.
 */
export function renderStopPage(routeObj, dirIdx, page = 0) {
  const stops = Array.isArray(routeObj.stopList) ? routeObj.stopList : [];
  const totalPages = Math.max(1, Math.ceil(stops.length / STOPS_PER_PAGE));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const start = safePage * STOPS_PER_PAGE;
  const slice = stops.slice(start, start + STOPS_PER_PAGE);

  const header = formatRouteDirection(routeObj);
  const text = [
    `🚌 <b>${escapeHtml(header)}</b>`,
    `請選擇車站（第 ${safePage + 1}/${totalPages} 頁，共 ${stops.length} 個站）：`,
  ].join('\n');

  const keyboard = [];
  for (let i = 0; i < slice.length; i += 2) {
    const row = [];
    const idxA = start + i;
    row.push({
      text: `${idxA + 1}. ${slice[i].name}`,
      callback_data: `s:${dirIdx}:${idxA}`,
    });
    if (slice[i + 1]) {
      const idxB = start + i + 1;
      row.push({
        text: `${idxB + 1}. ${slice[i + 1].name}`,
        callback_data: `s:${dirIdx}:${idxB}`,
      });
    }
    keyboard.push(row);
  }

  const navRow = [];
  if (safePage > 0) {
    navRow.push({ text: '⬅️ 上一頁', callback_data: `p:${dirIdx}:${safePage - 1}` });
  }
  if (safePage < totalPages - 1) {
    navRow.push({ text: '下一頁 ➡️', callback_data: `p:${dirIdx}:${safePage + 1}` });
  }
  if (navRow.length > 0) {
    keyboard.push(navRow);
  }

  keyboard.push([{ text: '🔙 返回方向列表', callback_data: 'back:dir' }]);

  return {
    text,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  };
}

/**
 * Fetch live ETA and build the stop ETA card with Refresh + Favorite Toggle buttons.
 */
export async function renderStopEta(chatId, routeObj, dirIdx, stopIdx) {
  const stopObj = routeObj.stopList?.[stopIdx];
  if (!stopObj) {
    return null;
  }

  const existingFavs = await getUserFavorites(chatId);
  const lines = [
    `🚌 <b>${escapeHtml(formatRouteDirection(routeObj))}</b>`,
    `🚏 車站：<b>${escapeHtml(stopObj.name)}</b>`,
    '',
  ];

  const keyboard = [];

  if (routeObj.company === 'mtr_hr') {
    const [etaUT, etaDT] = await fetchEtaBatch([
      buildStopItem(routeObj, stopObj, 'UT'),
      buildStopItem(routeObj, stopObj, 'DT'),
    ]);

    lines.push(`<b>往 ${escapeHtml(routeObj.dest)} 方向</b>`);
    lines.push(...formatEtaLines(etaUT, 'mtr_hr').map(escapeHtml));
    lines.push('');
    lines.push(`<b>往 ${escapeHtml(routeObj.orig)} 方向</b>`);
    lines.push(...formatEtaLines(etaDT, 'mtr_hr').map(escapeHtml));

    const itemUT = buildStopItem(routeObj, stopObj, 'UT');
    const itemDT = buildStopItem(routeObj, stopObj, 'DT');
    const favUT = existingFavs.some((f) => isSameBookmarkStop(f, itemUT));
    const favDT = existingFavs.some((f) => isSameBookmarkStop(f, itemDT));

    keyboard.push([
      { text: '🔄 重新整理', callback_data: `r:${dirIdx}:${stopIdx}` },
    ]);
    keyboard.push([
      {
        text: `${favUT ? '⭐ 已收藏' : '☆ 收藏'} (往${routeObj.dest})`,
        callback_data: `t:${dirIdx}:${stopIdx}:UT`,
      },
      {
        text: `${favDT ? '⭐ 已收藏' : '☆ 收藏'} (往${routeObj.orig})`,
        callback_data: `t:${dirIdx}:${stopIdx}:DT`,
      },
    ]);
  } else {
    const item = buildStopItem(routeObj, stopObj);
    const etaArray = await fetchSingleEta(item);
    lines.push(...formatEtaLines(etaArray, routeObj.company).map(escapeHtml));

    const isFav = existingFavs.some((f) => isSameBookmarkStop(f, item));
    keyboard.push([
      { text: '🔄 重新整理', callback_data: `r:${dirIdx}:${stopIdx}` },
      { text: isFav ? '⭐ 已收藏（點擊移除）' : '☆ 加入收藏', callback_data: `t:${dirIdx}:${stopIdx}` },
    ]);
  }

  lines.push('', `🕒 更新時間：${formatHkTime()}`);

  const page = Math.floor(stopIdx / STOPS_PER_PAGE);
  keyboard.push([
    { text: '📋 返回車站列表', callback_data: `p:${dirIdx}:${page}` },
    { text: '⭐ 我的收藏', callback_data: 'back:fav' },
  ]);

  return {
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  };
}

/**
 * Render the user's saved favorites list grouped by groupName.
 */
export function renderFavoritesList(favRows) {
  if (!favRows || favRows.length === 0) {
    return {
      text: [
        '⭐ <b>我的收藏路線</b>',
        '',
        '你尚未收藏任何車站。',
        '• 直接輸入路線號碼（例如 <code>1A</code>、<code>968</code>）查詢並加入收藏',
        '• 或直接傳送網頁版匯出的 <code>group.txt</code> 檔案同步收藏',
      ].join('\n'),
      parse_mode: 'HTML',
    };
  }

  const groups = new Map();
  for (const row of favRows) {
    const g = row.groupName || DEFAULT_GROUP_NAME;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(row);
  }

  const lines = [`⭐ <b>我的收藏路線</b>（共 ${favRows.length} 個車站）`, '點選車站即時查詢到站時間：'];
  const keyboard = [];

  let groupIdx = 0;
  for (const [groupName, items] of groups.entries()) {
    keyboard.push([
      {
        text: `📁 ${groupName} — 一次查詢全部 (${items.length})`,
        callback_data: `fg:${groupIdx}`,
      },
    ]);

    for (const item of items) {
      const companyName = getCompanyName(item.company);
      const label = `[${companyName}] ${item.route} · ${item.stopName}`;
      keyboard.push([
        {
          text: label.length > 60 ? `${label.slice(0, 59)}…` : label,
          callback_data: `fe:${item.id}`,
        },
      ]);
    }
    groupIdx++;
  }

  return {
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  };
}

/**
 * Render live ETA for a single saved favorite row.
 */
export async function renderFavoriteEta(favRow) {
  const etaArray = await fetchSingleEta({
    company: favRow.company,
    routeId: favRow.routeId,
    stop: favRow.stop,
    routeType: favRow.routeType || undefined,
    dir: favRow.dir || undefined,
    route: favRow.route,
  });

  const companyName = getCompanyName(favRow.company);
  const dirText = favRow.routeDesc ? ` ${favRow.routeDesc}` : '';
  const lines = [
    `⭐ <b>[${escapeHtml(companyName)}] ${escapeHtml(favRow.route)}${escapeHtml(dirText)}</b>`,
    `🚏 車站：<b>${escapeHtml(favRow.stopName)}</b>`,
    `📁 群組：${escapeHtml(favRow.groupName || DEFAULT_GROUP_NAME)}`,
    '',
    ...formatEtaLines(etaArray, favRow.company).map(escapeHtml),
    '',
    `🕒 更新時間：${formatHkTime()}`,
  ];

  return {
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '🔄 重新整理', callback_data: `fr:${favRow.id}` },
          { text: '🗑️ 移除收藏', callback_data: `fd:${favRow.id}` },
        ],
        [{ text: '🔙 返回收藏列表', callback_data: 'back:fav' }],
      ],
    },
  };
}

/**
 * Render batch live ETA for all stops in a favorite group.
 */
export async function renderGroupEta(groupName, groupIdx, items) {
  const etaResults = await fetchEtaBatch(
    items.map((item) => ({
      company: item.company,
      routeId: item.routeId,
      stop: item.stop,
      routeType: item.routeType || undefined,
      dir: item.dir || undefined,
      route: item.route,
    })),
  );

  const lines = [`📁 <b>${escapeHtml(groupName)}</b> — 即時到站時間`, ''];

  items.forEach((item, idx) => {
    const companyName = getCompanyName(item.company);
    const desc = item.routeDesc ? ` (${item.routeDesc})` : '';
    lines.push(`<b>[${escapeHtml(companyName)}] ${escapeHtml(item.route)}</b> · ${escapeHtml(item.stopName)}${escapeHtml(desc)}`);
    const etaLines = formatEtaLines(etaResults[idx], item.company).slice(0, 3);
    lines.push(...etaLines.map(escapeHtml));
    lines.push('');
  });

  lines.push(`🕒 更新時間：${formatHkTime()}`);

  return {
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: '🔄 重新整理群組', callback_data: `fg:${groupIdx}` }],
        [{ text: '🔙 返回收藏列表', callback_data: 'back:fav' }],
      ],
    },
  };
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
