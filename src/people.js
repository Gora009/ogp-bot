import { GatewayIntentBits } from 'discord.js';
import { db } from './db.js';
import { everywhere, hasRulesFor, isSeniorMember, memberHas, prosecutorFacts, syncProsecutorRecord } from './access.js';
import { isMainGuild } from './guard.js';
import { conf } from './config.js';
import { fetchMembers, rememberName } from './util.js';
import { handOverComplaints, workOf } from './workload.js';

/**
 * Базы прокуроров и судей бот ведёт сам:
 *  • при запуске и раз в 30 минут — полная сверка по ролям всех участников;
 *  • сразу при выдаче/снятии роли, входе и выходе участника;
 *  • сразу после изменения прав в /settings.
 * Нужен Server Members Intent; без него прокуроры попадают в базу, когда сами пользуются ботом.
 */
export const hasMembersIntent = (client) => client.options.intents.has(GatewayIntentBits.GuildMembers);

const isJudgeMember = (m) => !m.user.bot && memberHas(m, 'judge');

/** Полная сверка. Возвращает { prosecutors, seniors, judges, removed } или null, если сверять нечем. */
export async function syncPeople(client) {
  if (!hasMembersIntent(client)) return null;
  const byUser = new Map(); // один человек — его участники на всех серверах бота
  const judges = new Map();
  // основной сервер — последним: его ники перезаписывают ники со второго сервера в справочнике
  for (const g of [...client.guilds.cache.values()].sort((a, b) => Number(isMainGuild(a.id)) - Number(isMainGuild(b.id)))) {
    const members = await fetchMembers(g).catch((e) => { console.error(`Участники ${g.name}:`, e.message); return null; });
    if (!members) return null; // не удалось прочитать сервер — ничего не удаляем
    for (const m of members.values()) {
      rememberName(m);
      if (m.user.bot) continue;
      byUser.set(m.id, [...(byUser.get(m.id) ?? []), m]);
      if (isJudgeMember(m)) judges.set(m.id, m.displayName);
    }
  }
  // со всех серверов сразу: старший состав / «Прокурор» / отпуск — если есть хоть где-то, должность — самая высокая
  const pros = new Map();
  for (const [id, list] of byUser) {
    const p = prosecutorFacts(list);
    if (p) pros.set(id, { name: p.name, senior: p.senior, position: p.position, rank: p.rank?.id ?? null, leave: p.leave, takes: p.takes });
  }

  let removed = 0;
  // права «Прокурор» ещё никому не выданы — базу не трогаем, чтобы не стереть её по ошибке
  if (hasRulesFor('prosecutor') || hasRulesFor('senior') || hasRulesFor('approve') || hasRulesFor('full')) {
    const up = db.prepare(`INSERT INTO prosecutors(user_id,name,senior,position,rank_id,on_leave,takes) VALUES(?,?,?,?,?,?,?)
                           ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, senior=excluded.senior, position=excluded.position,
                           rank_id=excluded.rank_id, on_leave=excluded.on_leave, takes=excluded.takes`);
    for (const [id, p] of pros) up.run(id, p.name, p.senior, p.position, p.rank, p.leave, p.takes);
    for (const r of db.prepare('SELECT user_id FROM prosecutors').all()) {
      if (pros.has(r.user_id)) continue;
      db.prepare('DELETE FROM prosecutors WHERE user_id=?').run(r.user_id);
      removed++;
      // ушёл с сервера или сняли роль прокурора — его открытые жалобы другим
      if (!byUser.has(r.user_id)) handOverLeft(client, r.user_id).catch((e) => console.error(`передача жалоб ушедшего ${r.user_id}: ${e.message}`));
    }
  }
  if (hasRulesFor('judge')) {
    db.prepare('DELETE FROM judges').run();
    const ins = db.prepare('INSERT INTO judges(user_id,name) VALUES(?,?)');
    for (const [id, name] of judges) ins.run(id, name);
  }
  return { prosecutors: [...pros.values()].filter((p) => p.takes).length, noComplaints: [...pros.values()].filter((p) => !p.takes).length, seniors: [...pros.values()].filter((p) => p.senior).length, judges: judges.size, removed };
}

/** Одна сверка за раз; повторные запросы за 3 секунды склеиваются в одну */
let timer = null;
export function scheduleSync(client) {
  clearTimeout(timer);
  timer = setTimeout(() => syncPeople(client).catch((e) => console.error('Сверка прокуроров:', e.message)), 3000);
}

/**
 * Ушёл со всех серверов бота, не подав увольнение: его открытые жалобы — другим прокурорам (как при увольнении),
 * чтобы не висели за человеком, которому бот уже не может написать. При выключенной автоматике — только в журнал.
 */
async function handOverLeft(client, userId) {
  const n = workOf(userId).complaints.length;
  if (!n) return;
  if (!conf.automation()) { console.warn(`${userId} ушёл с сервера, за ним жалоб: ${n} — автоматика выключена, не передаю`); return; }
  const r = await handOverComplaints(client, userId);
  console.log(`${userId} ушёл с сервера: передано жалоб ${r.moved.length}${r.left.length ? `, не передано (некому): ${r.left.join(', ')}` : ''}`);
}

/** Один участник: роли изменились, зашёл или вышел */
function syncMember(m, left = false) {
  if (m.user?.bot) return;
  if (left) {
    // остался на другом сервере бота — запись пересчитывается по нему, а не удаляется
    const rest = everywhere(m).filter((x) => x !== m && x.guild?.id !== m.guild?.id);
    if (rest.length) { syncProsecutorRecord(rest[0]); return; }
    db.prepare('DELETE FROM prosecutors WHERE user_id=?').run(m.id);
    db.prepare('DELETE FROM judges WHERE user_id=?').run(m.id);
    handOverLeft(m.client, m.id).catch((e) => console.error(`передача жалоб ушедшего ${m.id}: ${e.message}`));
    return;
  }
  syncProsecutorRecord(m);
  if (hasRulesFor('judge')) {
    if (isJudgeMember(m)) db.prepare('INSERT OR REPLACE INTO judges(user_id,name) VALUES(?,?)').run(m.id, m.displayName);
    else db.prepare('DELETE FROM judges WHERE user_id=?').run(m.id);
  }
}

export function installPeopleSync(client) {
  if (!hasMembersIntent(client)) return;
  client.on('guildMemberUpdate', (_, m) => syncMember(m));
  client.on('guildMemberAdd', (m) => syncMember(m));
  client.on('guildMemberRemove', (m) => syncMember(m, true));
}
