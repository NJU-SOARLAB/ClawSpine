import fs from 'node:fs';
import path from 'node:path';
import {ExpenseTrendStore} from './expense-trends-store.mjs';

export function legacyArchiveOnly(env = process.env) {
  return env.SELF_EVOLUTION_ARCHIVE_ONLY === '1' || env.SELF_EVOLUTION_LEGACY_INTERACTIVE !== '1';
}

export function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** Compatibility for historic views; never ingest, create a database, or update anchors. */
export function createArchiveReader(root) {
  const trendStore = new ExpenseTrendStore(path.join(root, 'dashboard/state/expense-trend-anchors.json'));
  const reader = {
    snapshot: null, trendStore,
    refresh() {
      const snapshot = JSON.parse(fs.readFileSync(path.join(root, 'reports/report_snapshot.json'), 'utf8'));
      if (!snapshot?.snapshot_id || !snapshot.run) throw new Error('Archived report snapshot is invalid');
      this.snapshot = snapshot;
      this.trendStore.snapshot = snapshot;
      this.trendStore.cache.clear();
      return snapshot;
    },
    close() {},
  };
  reader.refresh();
  return reader;
}

export function archivedOversight(root) {
  const saved = readJsonFile(path.join(root, 'reports/oversight_snapshot.json'), null);
  const {csrf_token, ...snapshot} = saved || {};
  return {...snapshot, status: 'archived', read_only: true, service_connected: false,
    automatic_monitoring: false, paused: true, automatic_deadline_reached: true,
    messages: snapshot.messages || [], has_older: false,
    archive_note: saved ? '已保存的监督记录；不会恢复对话或巡检。' : '未保存公开监督投影；原始实验记录未改动。'};
}
