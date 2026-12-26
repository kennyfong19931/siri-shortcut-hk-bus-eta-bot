// Replicates the exact Siri Shortcut / Web App bookmark format
// used by btnBookmarkDownload and btnBookmarkUpload in src/js/bookmark.js.

export const ROUTE_SEPARATOR = '##';
export const GROUP_SEPARATOR = '\n';
export const DEFAULT_GROUP_NAME = '常用';
export const BOOKMARK_FILENAME = 'group.txt';

/**
 * Build the exact bookmark JSON object used by the Web App and Siri Shortcut.
 */
export function toBookmarkJson(record) {
  const extra = record.payload && typeof record.payload === 'object' ? record.payload : {};
  const obj = {
    company: record.company ?? extra.company ?? '',
    route: record.route ?? extra.route ?? '',
    routeId: record.routeId ?? extra.routeId ?? '',
    routeType: record.routeType ?? extra.routeType ?? '',
    routeDesc: record.routeDesc ?? extra.routeDesc ?? '',
    dir: record.dir ?? extra.dir ?? '',
    stop: record.stop ?? extra.stop ?? '',
    name: record.stopName ?? record.name ?? extra.name ?? '',
  };

  // Preserve optional Web App / Siri Shortcut metadata fields when present
  const optionalKeys = ['address', 'street', 'fare', 'fareHoliday', 'railwayFilterDir'];
  for (const key of optionalKeys) {
    const val = record[key] !== undefined ? record[key] : extra[key];
    if (val !== undefined && val !== null) {
      obj[key] = val;
    }
  }

  return obj;
}

/**
 * Company-specific equality matching isBoomarked() in src/js/bookmark.js.
 */
export function isSameBookmarkStop(a, b) {
  if (!a || !b) return false;
  const companyA = a.company === 'nwfb' ? 'ctb' : a.company;
  const companyB = b.company === 'nwfb' ? 'ctb' : b.company;

  let exist =
    companyA === companyB &&
    String(a.routeId ?? '') === String(b.routeId ?? '') &&
    String(a.stop ?? '') === String(b.stop ?? '');

  if (!exist) return false;

  switch (companyB) {
    case 'kmb':
      exist =
        exist &&
        String(a.routeType ?? '') === String(b.routeType ?? '') &&
        String(a.dir ?? '') === String(b.dir ?? '');
      break;
    case 'ctb':
    case 'nwfb':
    case 'mtr':
    case 'mtr_hr':
    case 'mtr_lr':
      exist = exist && String(a.dir ?? '') === String(b.dir ?? '');
      break;
    case 'gmb':
      exist = exist && String(a.routeType ?? '') === String(b.routeType ?? '');
      break;
    default:
      break;
  }

  return exist;
}

/**
 * Serialize database favorite rows into the exact group.txt format
 * produced by btnBookmarkDownload (saveBookmark / downloadBookmark).
 *
 * Format: one JSON object per line:
 *   {"GroupName":"{\"company\":\"kmb\",...}##{\"company\":\"ctb\",...}"}
 */
export function serializeBookmarks(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return '';
  }

  const groups = new Map();
  for (const row of rows) {
    const groupName = (row.groupName || DEFAULT_GROUP_NAME).trim() || DEFAULT_GROUP_NAME;
    if (!groups.has(groupName)) {
      groups.set(groupName, []);
    }
    groups.get(groupName).push(JSON.stringify(toBookmarkJson(row)));
  }

  const lines = [];
  for (const [groupName, routeJsonStrings] of groups.entries()) {
    lines.push(JSON.stringify({ [groupName]: routeJsonStrings.join(ROUTE_SEPARATOR) }));
  }

  return lines.join(GROUP_SEPARATOR);
}

/**
 * Parse a group.txt bookmark string (uploaded via btnBookmarkUpload / Telegram document)
 * into normalized entries ready to insert into the `favorites` table.
 *
 * Returns: { entries: Array<{ groupName, sortOrder, item }>, groups: string[] }
 */
export function parseBookmarks(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('Bookmark content must be text');
  }

  const cleaned = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) {
    return { entries: [], groups: [] };
  }

  const lines = cleaned.split(GROUP_SEPARATOR).filter((line) => line.trim().length > 0);
  const entries = [];
  const groups = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    let rowJson;
    try {
      rowJson = JSON.parse(lines[lineIdx]);
    } catch {
      throw new Error(`第 ${lineIdx + 1} 行 JSON 格式錯誤`);
    }

    if (!rowJson || typeof rowJson !== 'object' || Array.isArray(rowJson)) {
      throw new Error(`第 ${lineIdx + 1} 行必須為群組物件`);
    }

    for (const [groupName, rawValue] of Object.entries(rowJson)) {
      if (!groups.includes(groupName)) {
        groups.push(groupName);
      }
      if (typeof rawValue !== 'string' || !rawValue.trim()) {
        continue;
      }

      const routeChunks = rawValue.split(ROUTE_SEPARATOR).filter((chunk) => chunk.trim().length > 0);
      routeChunks.forEach((chunk, idx) => {
        let item;
        try {
          item = JSON.parse(chunk);
        } catch {
          throw new Error(`群組「${groupName}」第 ${idx + 1} 個車站 JSON 格式錯誤`);
        }

        if (!item || !item.company || !item.routeId || !item.stop) {
          throw new Error(`群組「${groupName}」第 ${idx + 1} 個車站缺少必要欄位 (company/routeId/stop)`);
        }

        entries.push({
          groupName,
          sortOrder: idx,
          item,
        });
      });
    }
  }

  return { entries, groups };
}
