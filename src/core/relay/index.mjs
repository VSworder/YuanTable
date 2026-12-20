// Adapted from YuanRelay (ProjectYuan).
/*
MIT License

Copyright (c) 2026 ProjectYuan contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
// Adapted from harnesses/agy.js. Only read index metadata, never derive a title from a prompt.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const SAFE_SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function parseWorkspaceUri(rawUris) {
  if (!rawUris) return null;
  let list = [];
  if (Array.isArray(rawUris)) {
    list = rawUris;
  } else if (typeof rawUris === 'string') {
    const trimmed = rawUris.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) list = parsed;
      else if (typeof parsed === 'string') list = [parsed];
    } catch {
      list = [trimmed];
    }
  }
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) continue;
    let p = item.trim();
    try {
      if (/^file:\/\//i.test(p)) {
        // 先解码 %3A 等盘符编码，再用 fileURLToPath 规范化为本地绝对路径
        const normUrl = p.replace(/^file:\/\/\/([a-zA-Z])%3[aA]\//, 'file:///$1:/');
        p = fileURLToPath(normUrl);
      }
      if (/^[a-z]:[\\/]/.test(p)) {
        p = p[0].toUpperCase() + p.slice(1);
      }
      if (!path.isAbsolute(p)) continue;
      const abs = path.resolve(p);
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        return abs;
      }
    } catch {
      /* ignore invalid uri */
    }
  }
  return null;
}

function pickColumn(colNames, candidates) {
  const lowMap = new Map(colNames.map((c) => [c.toLowerCase(), c]));
  for (const cand of candidates) {
    const hit = lowMap.get(cand.toLowerCase());
    if (hit && SAFE_SQL_IDENT.test(hit)) return hit;
  }
  return null;
}

function queryTableIntoMap(db, tableName, map, { onlyFillMissing = false } = {}) {
  if (!SAFE_SQL_IDENT.test(tableName)) return;
  let cols;
  try {
    cols = db.prepare(`PRAGMA table_info("${tableName}")`).all().map((r) => String(r.name || ''));
  } catch {
    return;
  }
  const idCol = pickColumn(cols, ['conversation_id', 'session_id', 'id']);
  const wsCol = pickColumn(cols, ['workspace_uris', 'workspaces', 'workspace', 'workspace_uri', 'cwd']);
  if (!idCol || !wsCol) return;
  const titleCol = pickColumn(cols, ['title', 'name', 'preview']);
  const srcCol = pickColumn(cols, ['source']);

  const selectCols = [`"${idCol}" AS _id`, `"${wsCol}" AS _ws`];
  if (titleCol) selectCols.push(`"${titleCol}" AS _title`);
  if (srcCol) selectCols.push(`"${srcCol}" AS _src`);

  let rows;
  try {
    rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM "${tableName}"`).all();
  } catch {
    return;
  }
  for (const r of rows) {
    const id = String(r._id || '').trim();
    if (!id) continue;
    if (!uuid.test(id)) continue;
    const prev = map.get(id);
    if (onlyFillMissing && prev) continue;
    const cwd = parseWorkspaceUri(r._ws);
    const title = titleCol ? String(r._title || '').trim() : '';
    const source = srcCol ? String(r._src || '').trim() : '';
    if (!prev) {
      map.set(id, { title, cwd, source });
    } else {
      map.set(id, {
        title: prev.title || title,
        cwd: prev.cwd || cwd,
        source: prev.source || source,
      });
    }
  }
}


export function desktopIndex(cfg) {
  const root = cfg.desktopBrainDir ? path.dirname(cfg.desktopBrainDir) : path.join(os.homedir(), '.gemini', 'antigravity');
  const file = fs.realpathSync(path.join(root, 'conversation_summaries.db'));
  const db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', {readOnly:true});
  const map = new Map();
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all()
      .map(t=>t.name).filter(n=>!/^sqlite_|_(data|idx|content|docsize|config)$/i.test(n));
    const rank = t => t==='conversation_summaries' ? 0 : /fts/i.test(t) ? 2 : 1;
    for (const t of tables.sort((a,b)=>rank(a)-rank(b)))
      queryTableIntoMap(db,t,map,{onlyFillMissing:true});
    return map;
  } finally { db.close(); }
}
export function desktopWorkspace(cfg, id) {
  return desktopIndex(cfg).get(id)?.cwd || null;
}
