import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { db } from './db.js';
import { fetchThreadState, fetchThreads } from './forum.js';
import { assign, closeFromForum, linkAssignDM, pickAuto, refreshMessage, retryDetails, syncThread } from './complaints.js';
import { postAlert } from './alerts.js';
import { messageUrl } from './mirror.js';
import { C, msk, nowTs, sendDM, stamp } from './util.js';
import { conf } from './config.js';
import { docName, isPetition, words } from './doc.js';

const OPEN_SQL = `SELECT * FROM complaints WHERE status IN ('assigned','accepted') AND assignee_id IS NOT NULL AND close_by IS NOT NULL`;
const FORUM_SYNC_MS = 3 * 60_000; // состояние тем на форуме (ответы, закрытие) — раз в 3 минуты
let lastForumSync = 0;
// тема удалена с форума (404) — больше её не открываем, иначе каждые 3 минуты одна и та же ошибка в журнале
try { db.exec('ALTER TABLE complaints ADD COLUMN forum_gone INTEGER NOT NULL DEFAULT 0'); } catch { /* уже есть */ }
// время ответов и покраски темы на форуме — только для системы (автозакрытие), на карточках не показывается
for (const col of ['first_reply_ts INTEGER', 'last_reply_ts INTEGER', 'last_post_url TEXT', 'painted_ts INTEGER', 'painted_label TEXT']) {
  try { db.exec(`ALTER TABLE complaints ADD COLUMN ${col}`); } catch { /* уже есть */ }
}
/** Через сколько после покраски темы бот закрывает жалобу сам */
const AUTO_CLOSE_SEC = 24 * 3600;

/**
 * Сроки по жалобе (от подачи на форуме): дедлайн ответа — нажать «Принять», дедлайн закрытия — закрыть жалобу.
 * После просрочки — ЛС исполнителю и карточка в канал просрочек, затем повтор исполнителю каждые N часов.
 */
// значения — в /settings (src/config.js): срок, часы напоминаний, интервал повтора

const left = (sec) => {
  const h = Math.max(0, Math.round(sec / 3600));
  return h >= 24 && h % 24 === 0 ? `${h / 24} ${h / 24 === 1 ? 'сутки' : 'суток'}` : `${h} ч`;
};
/** В журнал сервера: кому и что ушло (видно в journalctl -u ogp-bot) */
const logSent = (what, userId, ok) => console.log(`${what} → ${userId}: ${ok ? 'доставлено' : 'НЕ доставлено (закрыты ЛС или бот заблокирован)'}`);

/** Тема на форуме уже закрыта (замок или метка «Рассмотрено» / «Отказано»), а в боте жалоба открыта */
const forumClosed = (c) => !!c.forum_locked || /рассмотрен|отказан|закрыт/i.test(c.forum_label ?? '');
/**
 * Кнопки под ЛС о жалобе: «Закрыть» прямо из ЛС (карточку на сервере искать не нужно) и ссылка на карточку.
 * Сотрудник закрыл тему на форуме и забыл про бота — закрывает здесь же.
 */
const dmRows = (client, c) => [new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`c:cl:${c.thread_id}`).setLabel('Закрыть').setEmoji('📝').setStyle(ButtonStyle.Danger),
  ...[messageUrl(client, 'complaint', c.thread_id)].filter((u) => u && !u.includes('/undefined/'))
    .map((u) => new ButtonBuilder().setURL(u).setLabel('Карточка').setStyle(ButtonStyle.Link)),
  new ButtonBuilder().setURL(c.url).setLabel('Форум').setStyle(ButtonStyle.Link))];

/** Повтор после просрочки — тоже напоминание, в том же виде, что и первые два */
const nagEmbed = (c, now) =>
  new EmbedBuilder().setColor(C.warn).setTitle(`⏰ Напоминание о ${isPetition(c) ? 'ходатайстве' : 'жалобе'}`)
    .setDescription(`**${docName(c)}** ещё не ${words(c).closed} в боте.

` +
      `Срок закрытия истёк **${left(now - c.close_by)}** назад — ${msk(c.close_by)} MSK.
` +
      (forumClosed(c)
        ? 'Тема на форуме уже закрыта — нажмите «Закрыть» ниже и укажите ссылку на ответ.'
        : 'Пожалуйста, завершите работу по жалобе как можно скорее.'))
    .setFooter({ text: stamp() });

/** ЛС о просрочке — как в оригинале */
const OVERDUE_TEXT = {
  respond: ['Просрочен дедлайн ответа!', (c) => `Вы не ответили на ${isPetition(c) ? 'ходатайство' : 'жалобу'} **${isPetition(c) ? docName(c) : `№${c.number ?? '?'}`}** в установленный срок.`,
    'Пожалуйста, срочно займитесь этим!'],
  close: ['Просрочен дедлайн закрытия!', (c) => `**${docName(c)}** не ${words(c).closed} в установленный срок.`,
    'Пожалуйста, завершите работу по жалобе как можно скорее!'],
};
const overdueEmbed = (c, kind) => {
  const [title, line, ask] = OVERDUE_TEXT[kind];
  return new EmbedBuilder().setColor(C.danger).setTitle(`⚠️ ${title}`)
    .setDescription(`${line(c)}

${ask}`)
    .setFooter({ text: stamp() });
};

/** ЛС о просрочке — только исполнителю; старший состав и ответственные видят просрочку в канале «Просроченные дедлайны» */
const overdueRecipients = (c) => [c.assignee_id].filter(Boolean);
async function notifyOverdue(client, c, kind) {
  const payload = { embeds: [overdueEmbed(c, kind)], components: dmRows(client, c) };
  for (const id of overdueRecipients(c)) logSent(`Просрочка по жалобе №${c.number}`, id, await sendDM(client, id, payload));
}

const DEEP_PER_SYNC = 5; // сколько тем открывать напрямую за один проход (ушедшие дальше 3-й страницы и новые ответы)

/** «Покраска» темы — итоговая метка на форуме; через 24 ч после неё бот закрывает жалобу сам (closeFromForum) */
const PAINT = /^(рассмотрено|отказано)$/i;
/**
 * Состояние темы с форума: число ответов, время первого и последнего ответа, покраска.
 * Время покраски форум не отдаёт — это момент, когда бот впервые увидел итоговую метку (проверка раз в 3 минуты);
 * перекрасили — отсчёт заново, метку сняли — покраски нет. Ничего из этого не показывается на карточках.
 */
function applyState(id, s) {
  const c = db.prepare('SELECT painted_label FROM complaints WHERE thread_id=?').get(id);
  const now = nowTs();
  db.prepare(`UPDATE complaints SET replies=?, forum_checked_ts=?,
      first_reply_ts=COALESCE(first_reply_ts, ?), last_reply_ts=COALESCE(?, last_reply_ts), last_post_url=COALESCE(?, last_post_url)
      WHERE thread_id=?`)
    .run(s.replies, now, s.firstReplyTs ?? null, s.lastReplyTs ?? (s.replies > 0 ? s.lastTs ?? null : null), s.lastPostUrl ?? null, id);
  const label = (s.label ?? '').trim();
  if (PAINT.test(label)) {
    if (c?.painted_label !== label) db.prepare('UPDATE complaints SET painted_ts=?, painted_label=? WHERE thread_id=?').run(now, label, id);
  } else if (c?.painted_label) {
    db.prepare('UPDATE complaints SET painted_ts=NULL, painted_label=NULL WHERE thread_id=?').run(id);
  }
}

/** Обновляет по форуму ответы, метки и закрытые темы. */
async function syncForum(client, forumUrl, res) {
  const open = db.prepare(`SELECT thread_id, url, replies, first_reply_ts, last_post_url, painted_label FROM complaints
    WHERE status IN ('new','assigned','accepted')`).all();
  if (!open.length) return;
  const byId = new Map((await fetchThreads(forumUrl, 3)).map((t) => [t.id, t]));
  const missing = [];
  const details = []; // в списке, но нужно открыть тему: появились ответы (время первого / последнего) или покрасили
  for (const c of open) {
    const t = byId.get(c.thread_id);
    if (t) {
      const painted = PAINT.test((t.label ?? '').trim());
      if ((t.replies > 0 && (!c.first_reply_ts || t.replies !== c.replies)) || (painted && !c.last_post_url)) details.push(c);
      applyState(c.thread_id, t);
      await syncThread(client, t).catch((e) => console.error(`тема ${t.id}:`, e.message));
    } else missing.push(c);
  }
  // темы, ушедшие дальше 3-й страницы: открываем напрямую, по чуть-чуть, начиная с давно не проверенных;
  // темы с новыми ответами — первыми
  const gone = new Set(db.prepare('SELECT thread_id FROM complaints WHERE forum_gone=1').all().map((r) => r.thread_id));
  const ids = missing.map((c) => c.thread_id).filter((id) => !gone.has(id));
  const order = new Map(db.prepare(`SELECT thread_id, forum_checked_ts FROM complaints WHERE status IN ('new','assigned','accepted')`)
    .all().map((r) => [r.thread_id, r.forum_checked_ts ?? 0]));
  ids.sort((a, b) => order.get(a) - order.get(b));
  const queue = [...details.map((c) => c.thread_id), ...ids].slice(0, DEEP_PER_SYNC);
  for (const id of queue) {
    const c = open.find((x) => x.thread_id === id);
    try {
      const s = await fetchThreadState(c.url);
      applyState(id, s);
      // название из списка тут не приходит — только метка и закрытие
      await syncThread(client, { id, title: null, label: s.label, locked: s.locked }).catch(() => {});
    } catch (e) {
      // тема удалена — больше не проверяем; другая ошибка — отметим проверку, чтобы не застревать на ней
      const deleted = /HTTP 404/.test(e.message);
      db.prepare(`UPDATE complaints SET forum_checked_ts=?${deleted ? ', forum_gone=1' : ''} WHERE thread_id=?`).run(nowTs(), id);
      console.warn(`forum: тема ${id}${deleted ? ' удалена с форума — больше не проверяется' : `: ${e.message}`}`);
    }
  }
}

/**
 * Синхронизирует состояние форума, уведомляет о просрочках и автоназначает «зависшие» жалобы.
 * force — сходить на форум сразу, не дожидаясь трёхминутного интервала (/check_deadlines).
 */
export async function checkDeadlines(client, forumUrl, { force = false } = {}) {
  const res = { closed: 0, reminders: 0, overdueClose: 0, nags: 0, autoAssigned: 0 };
  if (force || Date.now() - lastForumSync >= FORUM_SYNC_MS) {
    lastForumSync = Date.now();
    await syncForum(client, forumUrl, res);
  }

  // автоматика выключена (/settings): состояние форума записываем, но сами ничего не шлём и не закрываем
  if (!conf.automation()) return res;
  const now = nowTs();
  const open = db.prepare(OPEN_SQL).all();
  for (const f of open) {
    // тему покрасили («Рассмотрено» / «Отказано») 24 ч назад, а в боте жалоба открыта — закрывает сам бот.
    // Жалобы без исполнителя сюда не попадают (OPEN_SQL) — висят, пока их не назначат
    if (f.painted_ts && now - f.painted_ts >= AUTO_CLOSE_SEC) {
      if (await closeFromForum(client, f).catch((e) => { console.error(`автозакрытие №${f.number}: ${e.message}`); return false; })) {
        res.closed++;
        continue;
      }
    }
    // 0) не нажал «Принять» до дедлайна ответа (24 ч с подачи) — вместо первого напоминания «⚠️ Просрочен дедлайн ответа!»
    // исполнителю и карточка в канал просрочек; напоминание этого же этапа уже не шлём
    if (f.status === 'assigned' && f.respond_by && now >= f.respond_by && !f.notified_respond) {
      db.prepare('UPDATE complaints SET notified_respond=1 WHERE thread_id=?').run(f.thread_id);
      logSent(`Просрочен ответ по жалобе №${f.number}`, f.assignee_id, await sendDM(client, f.assignee_id, { embeds: [overdueEmbed(f, 'respond')], components: dmRows(client, f) }));
      await postAlert(client, f, 'respond').catch((e) => console.error('alert:', e.message));
      res.overdueRespond = (res.overdueRespond ?? 0) + 1;
      continue;
    }
    // флаги ставятся до отправки — параллельный проход (/check_deadlines) не продублирует уведомления
    // 1) до дедлайна закрытия исполнителю ничего не пишем — как в оригинале: только «просрочен дедлайн ответа»
    // (выше) и просрочка закрытия (ниже)
    if (f.close_by > now) continue;

    // 2) дедлайн прошёл — ЛС только исполнителю, карточка в канал просрочек
    if (!f.notified_close) {
      db.prepare('UPDATE complaints SET notified_close=1, last_nag_ts=? WHERE thread_id=?').run(now, f.thread_id);
      await notifyOverdue(client, f, 'close');
      res.overdueClose++;
      // карточка в канал «Просроченные дедлайны» (если он поставлен) — там её видят ответственные и старший состав
      await postAlert(client, f, 'close').catch((e) => console.error('alert:', e.message));
      continue;
    }

    // 3) пока не закрыта — повторяем исполнителю каждые NAG_HOURS часов
    // тема удалена с форума — закрыть по ответу нечего: напоминания каждые N часов не шлём (жалоба в канале просрочек)
    if (f.forum_gone) continue;
    const nag = conf.repeatHours();
    if (nag > 0 && now - (f.last_nag_ts ?? 0) >= nag * 3600) {
      db.prepare('UPDATE complaints SET last_nag_ts=? WHERE thread_id=?').run(now, f.thread_id);
      logSent(`Повторное напоминание по жалобе №${f.number}`, f.assignee_id, await sendDM(client, f.assignee_id, { embeds: [nagEmbed(f, now)], components: dmRows(client, f) }));
      res.nags++;
    }
  }

  res.autoAssigned = await autoAssign(client);
  return res;
}

/** Жалобы, которые никто не взял за AUTO_ASSIGN_SEC, бот назначает сам. Вызывается каждые 10 секунд. */
let assigning = false;
export async function autoAssign(client) {
  const sec = conf.autoAssignSec();
  if (sec < 0 || assigning || !conf.automation()) return 0; // при 0 подхватывает жалобы, которым сразу никто не подошёл
  assigning = true;
  let n = 0;
  try {
    const stale = db.prepare(`SELECT * FROM complaints WHERE status='new' AND assignee_id IS NULL AND posted_ts<=?`)
      .all(nowTs() - sec);
    for (const s of stale) {
      // сведения о нарушителе ещё не получены — сначала они (на руководство жалобу получают не все), ждём до 30 мин
      const c = await retryDetails(client, s);
      if (!c || c.assignee_id || c.status !== 'new') continue;
      const uid = pickAuto(c);
      if (!uid) continue; // для этой жалобы подходящих нет (например, нет старшего состава)
      await refreshMessage(client, assign(client, c, uid, true));
      linkAssignDM(client, c.thread_id);
      n++;
    }
  } finally {
    assigning = false;
  }
  return n;
}
