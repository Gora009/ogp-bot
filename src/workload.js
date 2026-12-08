import { EmbedBuilder } from 'discord.js';
import { db } from './db.js';
import { pickAuto, reassign } from './complaints.js';
import { closeForLeave } from './mentoring.js';
import { C, displayNameOf, mskDate, nowTs, sendDM, stamp } from './util.js';
import { conf } from './config.js';
import { docName, isPetition } from './doc.js';

/**
 * Работа сотрудника: открытые жалобы, кураторство, дела на рассмотрении, обязанности ответственного.
 * Показывается руководству при одобрении отпуска и увольнения; жалобы при начале отпуска и при увольнении
 * передаются другим прокурорам (src/index.js — проверка раз в минуту).
 */
export function workOf(userId) {
  const one = (sql) => !!db.prepare(sql).get(userId);
  return {
    complaints: db.prepare(`SELECT * FROM complaints WHERE assignee_id=? AND status IN ('assigned','accepted') ORDER BY close_by`).all(userId),
    mentor: db.prepare(`SELECT * FROM mentorships WHERE mentor_id=? AND status IN ('pending','active')`).all(userId),
    mentee: db.prepare(`SELECT * FROM mentorships WHERE mentee_id=? AND status IN ('pending','active')`).all(userId),
    cases: db.prepare(`SELECT number FROM cases WHERE prosecutor_id=? AND status IN ('pending','rework')`).all(userId),
    duties: [
      one('SELECT 1 FROM deadline_responsible WHERE user_id=?') && 'ответственный за сроки жалоб',
      one('SELECT 1 FROM mentor_responsible WHERE user_id=?') && 'ответственный за кураторство',
    ].filter(Boolean),
  };
}

const plural = (n, one, few, many) => {
  const d = n % 10; const h = n % 100;
  return `${n} ${d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many}`;
};

/** Строки «Текущая работа» для карточки и окна одобрения; пусто — работы нет */
export function workLines(userId) {
  const w = workOf(userId);
  const out = [];
  if (w.complaints.length) {
    out.push(`Жалобы: ${w.complaints.map((c) => (isPetition(c) ? `х${docName(c).slice(1)}` : `№${c.number ?? '?'}`)).join(', ')} — ближайший срок ${mskDate(w.complaints[0].close_by)}`);
  }
  if (w.mentor.length) out.push(`Куратор у ${w.mentor.map((m) => `<@${m.mentee_id}>`).join(', ')}`);
  if (w.mentee.length) out.push(`Курируемый у ${w.mentee.map((m) => `<@${m.mentor_id}>`).join(', ')}`);
  if (w.cases.length) out.push(`${plural(w.cases.length, 'дело', 'дела', 'дел')} на рассмотрении: ${w.cases.map((c) => c.number).join(', ')}`);
  if (w.duties.length) out.push(`Назначен ${w.duties.join(', ')}`);
  return out;
}
/** Блок для описания карточки: «**Текущая работа:**\n• …» или '' */
export const workBlock = (userId) => {
  const l = workLines(userId);
  return l.length ? `\n\n**Текущая работа:**\n${l.map((x) => `• ${x}`).join('\n')}` : '';
};

/**
 * Передать все открытые жалобы сотрудника другим прокурорам — как при авто-назначении: по иерархии,
 * не обвиняемому, не отпускнику, наименее загруженному. Срок не меняется (он от подачи жалобы).
 * Возвращает { moved: [{ number, to }], left: [number] } — left: подходящего прокурора нет, жалоба осталась.
 */
export async function handOverComplaints(client, userId) {
  const moved = [];
  const left = [];
  for (const c of workOf(userId).complaints) {
    const to = pickAuto(c, [userId]);
    if (!to) { left.push(c.number ?? '?'); continue; }
    // в отчёт — только реально переданные: сорвалось — жалоба осталась за ним
    const ok = await reassign(client, c, to, true).then(() => true, (e) => { console.error(`передача жалобы №${c.number}: ${e.message}`); return false; });
    if (ok) moved.push({ number: c.number ?? '?', to }); else left.push(c.number ?? '?');
  }
  return { moved, left };
}
const movedText = ({ moved, left }) => [
  ...moved.map((m) => `№${m.number} → ${displayNameOf(m.to) ?? `<@${m.to}>`}`),
  ...(left.length ? [`Не передано (нет подходящего прокурора): ${left.map((n) => `№${n}`).join(', ')}`] : []),
].join('\n');

/** Кто сейчас в отпуске: одобренный отпуск через бота или роль «Отпуск», выданная вручную */
const onLeaveNow = () => {
  const n = nowTs();
  return db.prepare(`SELECT user_id FROM prosecutors WHERE on_leave=1
    UNION SELECT user_id FROM vacations WHERE status='approved' AND start_ts<=? AND end_ts>=?`).all(n, n).map((r) => r.user_id)
    // при одобрении выбрано «Переназначать жалобы: нет» — его жалобы не трогаем
    .filter((uid) => !db.prepare(`SELECT 1 FROM vacations WHERE user_id=? AND status='approved' AND keep_work=1
      AND start_ts<=? AND end_ts>=?`).get(uid, n, n));
};

/**
 * Раз в минуту: у кого начался отпуск, а жалобы ещё за ним — передаём. Сотруднику одно ЛС со списком,
 * в карточке отпуска — строка «Передано при начале отпуска».
 */
let handing = false;
/** Что в прошлый раз не удалось передать (сотрудник → номера): повторяем каждую минуту, но в журнал — только при изменении */
const stuck = new Map();
export async function handOverOnLeave(client) {
  if (handing || !conf.automation()) return;
  handing = true;
  try {
    for (const uid of onLeaveNow()) {
      if (!workOf(uid).complaints.length) continue;
      const r = await handOverComplaints(client, uid);
      if (!r.moved.length && !r.left.length) continue;
      const text = movedText(r);
      const leftKey = r.left.join(',');
      if (r.moved.length || stuck.get(uid) !== leftKey) {
        console.log(`Отпуск ${uid}: передано жалоб ${r.moved.length}, не передано ${r.left.length}${r.left.length ? ` (некому: ${leftKey})` : ''}`);
      }
      if (r.left.length) stuck.set(uid, leftKey); else stuck.delete(uid);
      const n = nowTs();
      const v = db.prepare(`SELECT id FROM vacations WHERE user_id=? AND status='approved' AND start_ts<=? AND end_ts>=?`).get(uid, n, n);
      if (v && r.moved.length) {
        db.prepare(`UPDATE vacations SET handover=TRIM(COALESCE(handover,'') || char(10) || ?) WHERE id=?`).run(text, v.id);
        onHandover?.(client, v.id);
      }
      if (r.moved.length) {
        await sendDM(client, uid, { embeds: [new EmbedBuilder().setColor(C.info).setTitle('🏖️ Жалобы переданы на время отпуска')
          .setDescription(text).setFooter({ text: stamp() })] });
      }
    }
  } finally {
    handing = false;
  }
}
/** vacations.js перерисовывает карточку отпуска (без циклического импорта) */
let onHandover = null;
export const setHandoverHook = (fn) => { onHandover = fn; };

/**
 * Увольнение одобрено: жалобы — другим прокурорам сразу; кураторство, где он куратор, — «отказ» с кнопкой
 * «Назначить заново»; где он курируемый — отменяется; обязанности ответственного снимаются.
 * Возвращает текст для карточки заявления.
 */
export async function handOverOnResign(client, userId, byId) {
  const w = workOf(userId);
  const r = await handOverComplaints(client, userId);
  for (const m of w.mentor) await closeForLeave(client, m, 'mentor', byId).catch((e) => console.error(`кураторство №${m.id}: ${e.message}`));
  for (const m of w.mentee) await closeForLeave(client, m, 'mentee', byId).catch((e) => console.error(`кураторство №${m.id}: ${e.message}`));
  db.prepare('DELETE FROM deadline_responsible WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM mentor_responsible WHERE user_id=?').run(userId);
  const lines = [];
  if (r.moved.length || r.left.length) lines.push(movedText(r));
  if (w.mentor.length) lines.push(`Кураторство над ${w.mentor.map((m) => `<@${m.mentee_id}>`).join(', ')} — нужно назначить нового куратора`);
  if (w.mentee.length) lines.push('Кураторство над ним отменено');
  if (w.cases.length) lines.push(`Дела на рассмотрении остаются за ним: ${w.cases.map((c) => c.number).join(', ')}`);
  return lines.join('\n');
}

try { db.exec('ALTER TABLE vacations ADD COLUMN handover TEXT'); } catch { /* уже есть */ }
try { db.exec('ALTER TABLE vacations ADD COLUMN keep_work INTEGER NOT NULL DEFAULT 0'); } catch { /* уже есть */ }
try { db.exec('ALTER TABLE resignations ADD COLUMN handover TEXT'); } catch { /* уже есть */ }
