#!/usr/bin/env node
// Inspect only closed backup files or disposable copies; never pass a live database.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export function analyzeSize(file) {
  const uri = pathToFileURL(fs.realpathSync(file));
  uri.search = '?mode=ro&immutable=1';
  const db = new DatabaseSync(uri, { readOnly: true });
  const quote = (s) => `"${s.replaceAll('"', '""')}"`;
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA cache_size=-8192');
    const number = (p) => Number(Object.values(db.prepare(`PRAGMA ${p}`).get())[0]);
    const schema = db.prepare("SELECT name,type,tbl_name FROM sqlite_schema WHERE type IN ('table','index') ORDER BY name").all();
    const sizes = new Map(db.prepare('SELECT name,sum(pgsize) AS bytes,sum(unused) AS unused FROM dbstat GROUP BY name').all().map((r) => [r.name, r]));
    const counts = new Map(schema.filter((s) => s.type === 'table').map((s) => [s.name, Number(db.prepare(`SELECT count(*) AS n FROM ${quote(s.name)}`).get().n)]));
    return {
      file: path.basename(file), bytes: fs.statSync(file).size,
      pageSize: number('page_size'), pages: number('page_count'), freePages: number('freelist_count'), autoVacuum: number('auto_vacuum'),
      objects: schema.map((s) => ({ name: s.name, type: s.type, table: s.tbl_name, rows: s.type === 'table' ? counts.get(s.name) : null, bytes: Number(sizes.get(s.name)?.bytes ?? 0), unused: Number(sizes.get(s.name)?.unused ?? 0) })),
    };
  } finally { db.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length < 3) throw new Error('Usage: node scripts/storage/analyze-size.mjs CLOSED_COPY.sqlite [...]');
  for (const file of process.argv.slice(2)) console.log(JSON.stringify(analyzeSize(file)));
}
