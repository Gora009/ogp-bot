import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, StringSelectMenuBuilder } from 'discord.js';
import { db, getSetting, setSetting } from './db.js';
import { PERMS, can, trustedUsers } from './access.js';
import { syncPeople } from './people.js';
import { RULES, isVacationRole, roleNorm } from './roles.js';
import { conf } from './config.js';
import { isMainGuild } from './guard.js';
import { C, EPH, stamp } from './util.js';

/**
 * Автонастройка (/settings → Общее) — выдаёт права ролям по их названиям. Сначала показывает план, применяет по кнопке.
 * Права только добавляются; снятые вручную в /settings → Доступ не возвращаются. Нераспознанным ролям, где есть люди,
 * можно выбрать должность из списка. Последнюю автонастройку можно отменить — убирается ровно то, что она добавила.
 */
// названия должностей и права по ним — в roles.js (их же бот применяет сам, без автонастройки)

db.exec(`CREATE TABLE IF NOT EXISTS autosetup_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT NOT NULL, ts INTEGER NOT NULL,
  prev_vacation TEXT, vacation_set INTEGER NOT NULL DEFAULT 0, undone INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS autosetup_added (run_id INTEGER NOT NULL, target_id TEXT NOT NULL, perm TEXT NOT NULL);`);

const permsOf = (roleId, kind) => db.prepare('SELECT perm FROM access WHERE target_id=? AND kind=?').all(roleId, kind).map((r) => r.perm);
const plural = (n, one, few, many) => {
  const d = n % 10; const h = n % 100;
  return `${n} ${d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many}`;
};
const people = (n) => plural(n, 'человек', 'человека', 'человек');

/** Что получит роль по правилу: уже есть, снято вручную (не вернётся), добавится */
function grant(roleId, perms) {
  const has = permsOf(roleId, 'role');
  const denied = permsOf(roleId, 'role_deny');
  return { has: perms.filter((p) => has.includes(p)), denied: perms.filter((p) => denied.includes(p)), add: perms.filter((p) => !has.includes(p) && !denied.includes(p)) };
}

/** План: какие роли сервера под какие правила подходят; нераспознанные роли, где есть люди, — на выбор */
export async function buildPlan(guild) {
  // число людей в ролях — из списка участников (нужен Server Members Intent); не получилось — без чисел
  await guild.members.fetch().catch(() => null);
  const counted = guild.members.cache.size >= Math.max(1, Math.floor((guild.memberCount ?? 0) * 0.9));
  const roles = [...guild.roles.cache.values()]
    .filter((r) => r.id !== guild.id && !r.managed) // без @everyone и ролей ботов
    .sort((a, b) => b.position - a.position);
  const items = [];
  const unknown = [];
  let vacation = null;
  // по названиям — только на основном сервере ОГП: на втором роль «Генеральный прокурор» может создать кто угодно.
  // Там все роли — в списке «Кем считать», права выдаются только выбором вручную
  const byName = isMainGuild(guild.id);
  for (const r of roles) {
    const n = roleNorm(r.name);
    const count = counted ? r.members.size : null;
    if (byName && !vacation && isVacationRole(n)) { vacation = { id: r.id, name: r.name, same: conf.vacationRoleId() === r.id }; continue; }
    const rule = byName ? RULES.find((x) => x.test(n)) : null;
    if (rule) { items.push({ id: r.id, name: r.name, rule: rule.label, count, ...grant(r.id, rule.perms) }); continue; }
    // пустые роли и взыскания («Выговор», «Предупреждение») не предлагаем
    if (count === 0 || /выговор|предупрежден|(^| )warn/.test(n)) continue;
    unknown.push({ id: r.id, name: r.name, count, manual: permsOf(r.id, 'role') });
  }
  return { items, unknown: unknown.slice(0, 25), vacation, choices: new Map(), picking: null, byName };
}

const pending = new Map(); // user_id → { plan, ts }
const lastRun = () => db.prepare('SELECT * FROM autosetup_runs WHERE undone=0 ORDER BY id DESC LIMIT 1').get();
const permList = (a) => a.map((p) => PERMS[p]?.[0] ?? p).join(', ');
const ruleByIdx = (k) => RULES[Number(k)];

/** Сколько всего будет добавлено (распознанные + выбранные вручную + роль «Отпуск») */
function toAdd(plan) {
  const out = [];
  for (const it of plan.items) for (const p of it.add) out.push([it.id, p]);
  for (const [roleId, k] of plan.choices) for (const p of grant(roleId, ruleByIdx(k).perms).add) out.push([roleId, p]);
  return out;
}

export function planEmbed(plan, i) {
  const lines = [];
  if (plan.items.length) {
    lines.push('**Распознано по названию**');
    for (const it of plan.items) {
      const what = it.add.length ? `добавится: ${permList(it.add)}` : 'всё уже выдано';
      const denied = it.denied.length ? `\n  снято вручную, не вернётся: ${permList(it.denied)}` : '';
      lines.push(`• **${it.name}** → ${it.rule}${it.count != null ? ` · ${people(it.count)}` : ''}\n  ${what}${denied}`);
    }
  }
  if (plan.vacation) {
    lines.push('', `**Роль «Отпуск»:** ${plan.vacation.name}${plan.vacation.same ? ' — уже настроена' : ' — будет выдаваться в день начала отпуска'}`);
  }
  if (!plan.byName) lines.push('Это не основной сервер ОГП: по названиям ролей бот здесь права не выдаёт — только по вашему выбору ниже.');
  if (plan.unknown.length) {
    lines.push('', '**Не распознано** — бот их не трогает, пока вы не выберете должность в списке ниже');
    for (const u of plan.unknown) {
      const k = plan.choices.get(u.id);
      const manual = u.manual.length ? ` · вручную: ${permList(u.manual)}` : '';
      lines.push(`• ${u.name}${u.count != null ? ` · ${people(u.count)}` : ''}${manual}${k != null ? `\n  → **${ruleByIdx(k).label}** (выбрано): ${permList(grant(u.id, ruleByIdx(k).perms).add) || 'всё уже выдано'}` : ''}`);
    }
  }
  const total = toAdd(plan).length;
  lines.push('', total ? `Будет добавлено прав: **${total}**. Права только добавляются, ничего не удаляется.` : 'Добавлять нечего — всё уже выдано.');
  // кто останется с доступом к настройке после применения
  const fullRoles = [...plan.items.filter((x) => x.add.includes('full') || x.has.includes('full')).map((x) => x.id),
    ...[...plan.choices].filter(([, k]) => ruleByIdx(k).perms.includes('full')).map(([id]) => id)];
  const invokerKeeps = i.guild.ownerId === i.user.id || trustedUsers.has(i.user.id) || fullRoles.some((r) => i.member?.roles?.cache?.has(r));
  if (fullRoles.length && !invokerKeeps) {
    lines.push('', '⚠️ После применения настраивать бота смогут только роли ГП и владелец сервера. У вас такой роли нет.');
  }
  const run = lastRun();
  if (run) lines.push('', `Последняя автонастройка: <t:${run.ts}:f>, <@${run.user_id}>.`);
  const text = lines.join('\n');
  return new EmbedBuilder().setColor(C.info).setTitle('⚙️ Автонастройка по ролям')
    .setDescription(text.length > 4000 ? `${text.slice(0, 3990)}…` : text || 'Ролей с понятными названиями не нашлось.')
    .setFooter({ text: stamp() });
}

export function planComponents(plan) {
  const rows = [];
  if (plan.unknown.length) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('auto:pick')
      .setPlaceholder('Нераспознанная роль — выбрать должность…')
      .addOptions(plan.unknown.map((u) => ({
        label: u.name.slice(0, 100), value: u.id, default: plan.picking === u.id,
        description: [u.count != null ? people(u.count) : null,
          plan.choices.has(u.id) ? `выбрано: ${ruleByIdx(plan.choices.get(u.id)).label}` : null].filter(Boolean).join(' · ').slice(0, 100) || undefined,
      })))));
  }
  if (plan.picking) {
    const name = plan.unknown.find((u) => u.id === plan.picking)?.name ?? 'роль';
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`auto:as:${plan.picking}`)
      .setPlaceholder(`Кем считать «${name}»`.slice(0, 150))
      .addOptions([{ label: 'Не трогать', value: 'skip', description: 'Бот не выдаёт этой роли прав' },
        ...RULES.map((r, k) => ({ label: r.label, value: String(k), description: permList(r.perms).slice(0, 100), default: plan.choices.get(plan.picking) === String(k) }))])));
  }
  const buttons = [
    new ButtonBuilder().setCustomId('auto:ok').setLabel('Применить').setEmoji('✅').setStyle(ButtonStyle.Success)
      .setDisabled(!toAdd(plan).length && !(plan.vacation && !plan.vacation.same)),
    new ButtonBuilder().setCustomId('auto:no').setLabel('Закрыть').setEmoji('❌').setStyle(ButtonStyle.Secondary),
  ];
  if (lastRun()) buttons.splice(1, 0, new ButtonBuilder().setCustomId('auto:undo').setLabel('Отменить последнюю').setEmoji('↩️').setStyle(ButtonStyle.Danger));
  rows.push(new ActionRowBuilder().addComponents(buttons));
  return rows;
}

export async function autosetup(client, i) {
  await i.deferReply(EPH);
  const plan = await buildPlan(i.guild);
  pending.set(i.user.id, { plan, ts: Date.now() });
  return i.editReply({ embeds: [planEmbed(plan, i)], components: planComponents(plan) });
}

/** Убрать то, что добавила последняя автонастройка (права, которые с тех пор выдали вручную заново, тоже уйдут — они те же) */
async function undoLast(client, i) {
  const run = lastRun();
  if (!run) return i.update({ content: 'Отменять нечего.', embeds: [], components: [] });
  const added = db.prepare('SELECT target_id, perm FROM autosetup_added WHERE run_id=?').all(run.id);
  const del = db.prepare(`DELETE FROM access WHERE target_id=? AND perm=? AND kind='role'`);
  let removed = 0;
  for (const a of added) removed += Number(del.run(a.target_id, a.perm).changes);
  if (run.vacation_set) setSetting('vacation_role_id', run.prev_vacation ?? '');
  db.prepare('UPDATE autosetup_runs SET undone=1 WHERE id=?').run(run.id);
  console.log(`Автонастройка №${run.id} отменена — ${i.user.id}: убрано прав ${removed}`);
  await i.update({ content: '⏳ Отменяю…', embeds: [], components: [] });
  await syncPeople(client);
  return i.editReply({
    content: '',
    embeds: [new EmbedBuilder().setColor(C.warn).setTitle('↩️ Автонастройка отменена')
      .setDescription(`Убрано прав: **${removed}**${run.vacation_set ? '\nРоль «Отпуск» — как была до неё.' : ''}\n\nПроверить: \`/settings\` → Доступ.`)
      .setFooter({ text: stamp() })],
  });
}

export async function handleAuto(client, i) {
  const [, action, arg] = i.customId.split(':');
  if (action === 'no') { pending.delete(i.user.id); return i.update({ content: 'Автонастройка закрыта.', embeds: [], components: [] }); }
  if (!can(i, 'full')) return i.reply({ content: '⛔ Автонастройка — только для «Полного доступа» (ГП или владелец).', ...EPH });
  if (action === 'undo') { pending.delete(i.user.id); return undoLast(client, i); }
  const saved = pending.get(i.user.id);
  if (!saved || Date.now() - saved.ts > 15 * 60_000) {
    pending.delete(i.user.id);
    return i.update({ content: '⚠️ План устарел — запустите автонастройку заново: /settings → Общее.', embeds: [], components: [] });
  }
  const { plan } = saved;
  if (action === 'pick') { plan.picking = i.values[0]; return i.update({ embeds: [planEmbed(plan, i)], components: planComponents(plan) }); }
  if (action === 'as') {
    if (i.values[0] === 'skip') plan.choices.delete(arg); else plan.choices.set(arg, i.values[0]);
    plan.picking = null;
    return i.update({ embeds: [planEmbed(plan, i)], components: planComponents(plan) });
  }
  if (action !== 'ok') return;
  pending.delete(i.user.id);

  const adds = toAdd(plan);
  const setVacation = !!(plan.vacation && !plan.vacation.same);
  const run = Number(db.prepare('INSERT INTO autosetup_runs(user_id,guild_id,ts,prev_vacation,vacation_set) VALUES(?,?,?,?,?)')
    .run(i.user.id, i.guild.id, Math.floor(Date.now() / 1000), getSetting('vacation_role_id'), setVacation ? 1 : 0).lastInsertRowid);
  const ins = db.prepare(`INSERT OR IGNORE INTO access(target_id,kind,perm) VALUES(?,'role',?)`);
  const log = db.prepare('INSERT INTO autosetup_added(run_id,target_id,perm) VALUES(?,?,?)');
  let added = 0;
  for (const [roleId, p] of adds) if (ins.run(roleId, p).changes) { added++; log.run(run, roleId, p); }
  if (setVacation) setSetting('vacation_role_id', plan.vacation.id);
  console.log(`Автонастройка №${run} — ${i.user.id}: добавлено прав ${added}${setVacation ? ', роль «Отпуск»' : ''}`);

  await i.update({ content: '⏳ Применяю…', embeds: [], components: [] });
  // база прокуроров: сразу всех, если есть интент участников; иначе прокуроры попадут в неё сами при первом действии
  const r = await syncPeople(client);
  const note = r
    ? `Прокуроров в базе: **${r.prosecutors}** (старший состав: **${r.seniors}**), судей: **${r.judges}**.\nДальше бот следит за ролями сам.`
    : 'Server Members Intent выключен — прокуроры попадут в базу сами, когда воспользуются ботом.';
  return i.editReply({
    content: '',
    embeds: [new EmbedBuilder().setColor(C.success).setTitle('✅ Автонастройка применена')
      .setDescription(`Добавлено прав: **${added}**` + (setVacation ? `\nРоль «Отпуск»: <@&${plan.vacation.id}>` : '') +
        `\n\n${note}\n\nПроверить и поправить: \`/settings\` → Доступ. Отменить: снова «Автонастройка по ролям» → «Отменить последнюю».`)
      .setFooter({ text: stamp() })],
  });
}
