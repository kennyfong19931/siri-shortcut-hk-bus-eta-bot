import { table, integer, text, json, index, sql } from 'sdk/db';

/**
 * Saved favorite stops per Telegram chat.
 * Aligned with the Siri Shortcut / Web App bookmark format (groupName + stop JSON fields).
 */
export const favorites = table(
  'favorites',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    chatId: integer('chat_id').notNull(),
    groupName: text('group_name').notNull().default('常用'),
    company: text('company').notNull(),
    route: text('route').notNull(),
    routeId: text('route_id').notNull(),
    routeType: text('route_type').default(''),
    routeDesc: text('route_desc').default(''),
    dir: text('dir').default(''),
    stop: text('stop').notNull(),
    stopName: text('stop_name').notNull(),
    payload: json('payload'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    chatGroupIdx: index('idx_favorites_chat_group').on(t.chatId, t.groupName, t.sortOrder),
    chatStopIdx: index('idx_favorites_chat_stop').on(t.chatId, t.company, t.routeId, t.stop),
  }),
);

/**
 * Per-chat interaction state (active route lookup, selected direction, pagination, etc.).
 */
export const userState = table('user_state', {
  chatId: integer('chat_id').primaryKey(),
  state: json('state').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});
