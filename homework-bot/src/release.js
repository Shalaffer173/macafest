// Рассылка «что нового» после обновления: один раз на версию, всем, кто не отписался (/news).
// Текст — раздел версии из CHANGELOG.md.

/** Раздел «## версия» из changelog без заголовка, или null. */
export function releaseNotes(changelog, version) {
  const lines = String(changelog ?? '').split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##\s/.test(l));
  const body = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
  return body || null;
}

/** Сравнение версий вида 0.8.0: >0, если a новее b. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

/**
 * Рассылает заметки о версии, если о ней ещё не рассказывали.
 * Сначала запоминает версию, потом шлёт — при падении посреди рассылки повторов не будет.
 * Возвращает число отправленных сообщений.
 */
export async function announceRelease({ db, send, version, changelog, pause = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const last = db.prepare("SELECT value FROM app_meta WHERE key = 'announced_version'").get()?.value;
  if (last && compareVersions(version, last) <= 0) return 0;
  db.prepare(`INSERT INTO app_meta (key, value) VALUES ('announced_version', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(version);
  const notes = releaseNotes(changelog, version);
  if (!notes) return 0;
  // «### ✨ Новое» → «✨ Новое:» — в Telegram решётки выглядели бы мусором.
  const body = notes.replace(/^###\s+(.+)$/gm, '$1:').replace(/\n{3,}/g, '\n\n');
  const text = `🆕 Обновление бота до версии ${version}\n\n${body}\n\nНе присылать такие сообщения: /news`;
  const ids = db.prepare('SELECT tg_id FROM users WHERE news = 1').all().map((r) => r.tg_id);
  let sent = 0;
  for (const id of ids) {
    await send(id, text);
    sent++;
    await pause(100); // Telegram не любит быстрые массовые рассылки
  }
  return sent;
}
