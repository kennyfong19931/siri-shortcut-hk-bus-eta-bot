import { api, db, BotApiError } from 'sdk';
import { eq, and } from 'sdk/db';
import { favorites } from '../schema.js';
import { fetchRoute } from '../lib/hkEtaApi.js';
import { DEFAULT_GROUP_NAME, isSameBookmarkStop } from '../lib/bookmarkCodec.js';
import {
  buildStopItem,
  getUserFavorites,
  getUserState,
  renderDirectionPicker,
  renderFavoriteEta,
  renderFavoritesList,
  renderGroupEta,
  renderStopEta,
  renderStopPage,
  saveUserState,
} from '../lib/botViews.js';

export default async function (query) {
  const chatId = query?.message?.chat?.id;
  const messageId = query?.message?.message_id;
  const data = query?.data || '';

  if (!chatId || !messageId || !data) {
    await safeAnswer(query.id);
    return;
  }

  const parts = data.split(':');
  const action = parts[0];

  try {
    // 1. Back to favorites list
    if (action === 'back' && parts[1] === 'fav') {
      const favRows = await getUserFavorites(chatId);
      await editView(chatId, messageId, renderFavoritesList(favRows));
      await safeAnswer(query.id);
      return;
    }

    // 2. Favorite single stop ETA / refresh
    if (action === 'fe' || action === 'fr') {
      const favId = Number(parts[1]);
      const favRow = await db
        .select()
        .from(favorites)
        .where(and(eq(favorites.id, favId), eq(favorites.chatId, chatId)))
        .get();

      if (!favRow) {
        await safeAnswer(query.id, '找不到此收藏車站', true);
        return;
      }

      const view = await renderFavoriteEta(favRow);
      await editView(chatId, messageId, view);
      await safeAnswer(query.id, action === 'fr' ? '已更新到站時間' : undefined);
      return;
    }

    // 3. Remove favorite from favorite ETA view
    if (action === 'fd') {
      const favId = Number(parts[1]);
      await db
        .delete(favorites)
        .where(and(eq(favorites.id, favId), eq(favorites.chatId, chatId)))
        .run();

      const favRows = await getUserFavorites(chatId);
      await editView(chatId, messageId, renderFavoritesList(favRows));
      await safeAnswer(query.id, '已移除收藏');
      return;
    }

    // 4. Batch ETA for a favorite group
    if (action === 'fg') {
      const targetGroupIdx = Number(parts[1]);
      const favRows = await getUserFavorites(chatId);
      const groups = new Map();
      for (const row of favRows) {
        const g = row.groupName || DEFAULT_GROUP_NAME;
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(row);
      }

      const groupEntries = [...groups.entries()];
      const target = groupEntries[targetGroupIdx];
      if (!target) {
        await safeAnswer(query.id, '找不到該收藏群組', true);
        return;
      }

      const [groupName, items] = target;
      const view = await renderGroupEta(groupName, targetGroupIdx, items);
      await editView(chatId, messageId, view);
      await safeAnswer(query.id, '已更新群組到站時間');
      return;
    }

    // 5. Route-scoped interactions require user_state
    const state = await getUserState(chatId);
    if (!state?.routeNo) {
      await safeAnswer(query.id, '查詢已過期，請重新輸入路線號碼', true);
      return;
    }

    const routes = await fetchRoute(state.routeNo);
    if (!routes || routes.length === 0) {
      await safeAnswer(query.id, '無法讀取路線資料，請重新查詢', true);
      return;
    }

    // 5a. Back to direction picker
    if (action === 'back' && parts[1] === 'dir') {
      await saveUserState(chatId, { ...state, dirIdx: null, page: 0 });
      await editView(chatId, messageId, renderDirectionPicker(state.routeNo, routes));
      await safeAnswer(query.id);
      return;
    }

    // 5b. Direction selected -> show first page of stops
    if (action === 'd') {
      const dirIdx = Number(parts[1]);
      const routeObj = routes[dirIdx];
      if (!routeObj) {
        await safeAnswer(query.id, '無效的方向選擇', true);
        return;
      }
      await saveUserState(chatId, { ...state, dirIdx, page: 0 });
      await editView(chatId, messageId, renderStopPage(routeObj, dirIdx, 0));
      await safeAnswer(query.id);
      return;
    }

    // 5c. Paginated stop list
    if (action === 'p') {
      const dirIdx = Number(parts[1]);
      const page = Number(parts[2]);
      const routeObj = routes[dirIdx];
      if (!routeObj) {
        await safeAnswer(query.id, '無效的方向選擇', true);
        return;
      }
      await saveUserState(chatId, { ...state, dirIdx, page });
      await editView(chatId, messageId, renderStopPage(routeObj, dirIdx, page));
      await safeAnswer(query.id);
      return;
    }

    // 5d. Stop ETA view / refresh
    if (action === 's' || action === 'r') {
      const dirIdx = Number(parts[1]);
      const stopIdx = Number(parts[2]);
      const routeObj = routes[dirIdx];
      if (!routeObj) {
        await safeAnswer(query.id, '無效的車站選擇', true);
        return;
      }
      const view = await renderStopEta(chatId, routeObj, dirIdx, stopIdx);
      if (!view) {
        await safeAnswer(query.id, '找不到該車站', true);
        return;
      }
      await editView(chatId, messageId, view);
      await safeAnswer(query.id, action === 'r' ? '已更新到站時間' : undefined);
      return;
    }

    // 5e. Toggle favorite for a stop
    if (action === 't') {
      const dirIdx = Number(parts[1]);
      const stopIdx = Number(parts[2]);
      const dirOverride = parts[3]; // 'UT' or 'DT' for mtr_hr
      const routeObj = routes[dirIdx];
      const stopObj = routeObj?.stopList?.[stopIdx];
      if (!routeObj || !stopObj) {
        await safeAnswer(query.id, '找不到該車站', true);
        return;
      }

      const candidate = buildStopItem(routeObj, stopObj, dirOverride);
      const existingFavs = await getUserFavorites(chatId);
      const matched = existingFavs.find((f) => isSameBookmarkStop(f, candidate));

      let toast;
      if (matched) {
        await db
          .delete(favorites)
          .where(and(eq(favorites.id, matched.id), eq(favorites.chatId, chatId)))
          .run();
        toast = '已從收藏移除';
      } else {
        await db
          .insert(favorites)
          .values({
            chatId,
            groupName: DEFAULT_GROUP_NAME,
            company: candidate.company,
            route: candidate.route,
            routeId: candidate.routeId,
            routeType: candidate.routeType,
            routeDesc: candidate.routeDesc,
            dir: candidate.dir,
            stop: candidate.stop,
            stopName: candidate.name,
            payload: candidate,
            sortOrder: existingFavs.length,
          })
          .run();
        toast = `已加入「${DEFAULT_GROUP_NAME}」收藏`;
      }

      const view = await renderStopEta(chatId, routeObj, dirIdx, stopIdx);
      if (view) {
        await editView(chatId, messageId, view);
      }
      await safeAnswer(query.id, toast);
      return;
    }

    await safeAnswer(query.id);
  } catch (err) {
    console.error('callback_query error:', err);
    await safeAnswer(query.id, '處理請求時發生錯誤，請稍後再試', true);
  }
}

async function editView(chatId, messageId, view) {
  try {
    await api.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      ...view,
    });
  } catch (err) {
    if (err instanceof BotApiError && err.code === 400 && /message is not modified/i.test(err.description || '')) {
      return;
    }
    throw err;
  }
}

async function safeAnswer(callbackQueryId, text, showAlert = false) {
  try {
    const params = { callback_query_id: callbackQueryId };
    if (text) params.text = text;
    if (showAlert) params.show_alert = true;
    await api.answerCallbackQuery(params);
  } catch (err) {
    console.warn('answerCallbackQuery failed:', err?.message || err);
  }
}
