import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, Routes, StringSelectMenuBuilder } from 'discord.js';
import { db, setSetting } from './db.js';
import { can, notifyAccessChange } from './access.js';
import { isAllowedGuild } from './guard.js';
import { C, EPH, fetchMembers, nowTs, stamp } from './util.js';
import { repostPanel } from './admin.js';

/**
 * Починка сервера после рейда / взлома (/repair).
 *
 * Снимок: раз в 6 часов бот сохраняет устройство своих серверов — роли (права, цвет, порядок), каналы (категория,
 * порядок, права доступа, настройки форумов) и кто какие роли носит. Снимки хранятся 14 дней.
 *
 * /repair: по журналу аудита Discord (45 дней) находит виновника — того, кто массово удалял каналы и роли, банил
 * и кикал, — и показывает план: что удалено и как вернуть. По кнопке бот:
 *  • банит виновника и удаляет созданные им во время рейда каналы и роли;
 *  • создаёт удалённые роли и каналы заново — по снимку до рейда, а если снимка нет — по журналу аудита
 *    (в журнале нет порядка в списке, тем, кто носил роль, и описания канала);
 *  • возвращает порядок ролей и каналов, снимает баны виновника, возвращает людям роли;
 *  • тем, кого выгнали, роли выдаются, когда они зайдут снова (return_roles);
 *  • переключает настройки бота (доступ, роль «Отпуск», панели) на новые роли и каналы.
 * Сообщения из удалённых каналов не возвращаются — Discord их не хранит.
 */
db.exec(`CREATE TABLE IF NOT EXISTS server_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, ts INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_snapshots_guild ON server_snapshots(guild_id, ts);
CREATE TABLE IF NOT EXISTS return_roles (user_id TEXT NOT NULL, role_id TEXT NOT NULL, PRIMARY KEY (user_id, role_id));`);

const SNAP_EVERY = 6 * 3600;
const SNAP_KEEP = 14 * 86400;
const REASON = 'Починка сервера (/repair)';
const T = { CHANNEL_CREATE: 10, CHANNEL_DELETE: 12, KICK: 20, BAN: 22, MEMBER_ROLES: 25, ROLE_CREATE: 30, ROLE_DELETE: 32 };
const DESTRUCTIVE = new Set([T.CHANNEL_DELETE, T.KICK, T.BAN, T.ROLE_DELETE]);
const MIN_DAMAGE = 3; // столько разрушительных действий — уже подозрительно
const tsOf = (id) => Number((BigInt(id) >> 22n) + 1420070400000n);
const norm = (s) => String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '');
const TYPE = { 0: '💬', 2: '🔊', 4: '📁', 5: '📢', 13: '🎙️', 15: '🗂️' };

/* ---------- снимки ---------- */

function snapshotOf(g, members) {
  const roles = [...g.roles.cache.values()].filter((r) => r.id !== g.id).map((r) => ({
    id: r.id, name: r.name, color: r.color, permissions: r.permissions.bitfield.toString(), hoist: r.hoist,
    mentionable: r.mentionable, position: r.position, managed: r.managed, unicode_emoji: r.unicodeEmoji ?? null,
  }));
  const channels = [...g.channels.cache.values()].filter((c) => !c.isThread()).map((c) => ({
    id: c.id, name: c.name, type: c.type, parent_id: c.parentId ?? null, position: c.rawPosition ?? 0, topic: c.topic ?? null,
    nsfw: !!c.nsfw, rate_limit_per_user: c.rateLimitPerUser ?? 0, bitrate: c.bitrate, user_limit: c.userLimit,
    rtc_region: c.rtcRegion ?? null, video_quality_mode: c.videoQualityMode,
    available_tags: c.availableTags?.map((t) => ({ name: t.name, moderated: t.moderated, emoji_id: t.emoji?.id ?? null, emoji_name: t.emoji?.name ?? null })),
    default_reaction_emoji: c.defaultReactionEmoji ? { emoji_id: c.defaultReactionEmoji.id ?? null, emoji_name: c.defaultReactionEmoji.name ?? null } : null,
    default_thread_rate_limit_per_user: c.defaultThreadRateLimitPerUser, default_sort_order: c.defaultSortOrder ?? null,
    default_forum_layout: c.defaultForumLayout, default_auto_archive_duration: c.defaultAutoArchiveDuration,
    permission_overwrites: [...c.permissionOverwrites.cache.values()].map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() })),
  }));
  const people = members ? [...members.values()].filter((m) => !m.user.bot)
    .map((m) => [m.id, [...m.roles.cache.keys()].filter((id) => id !== g.id && !g.roles.cache.get(id)?.managed)]) : null;
  return { roles, channels, members: people };
}

/** Раз в 6 часов — снимок каждого своего сервера (вызывается из фонового цикла, сам решает, пора ли) */
export async function snapshotGuilds(client) {
  for (const g of client.guilds.cache.values()) {
    if (!isAllowedGuild(g.id)) continue;
    const last = db.prepare('SELECT MAX(ts) ts FROM server_snapshots WHERE guild_id=?').get(g.id)?.ts ?? 0;
    if (nowTs() - last < SNAP_EVERY - 60) continue;
    // идёт разгром — такой снимок не нужен (он затёр бы «здоровое» состояние в будущем выборе)
    if (await recentDamage(client, g)) { console.warn(`Снимок ${g.name} пропущен: на сервере сейчас массово удаляют / банят`); continue; }
    const members = await fetchMembers(g).catch(() => null);
    const data = snapshotOf(g, members);
    db.prepare('INSERT INTO server_snapshots(guild_id, ts, data) VALUES(?,?,?)').run(g.id, nowTs(), JSON.stringify(data));
    db.prepare('DELETE FROM server_snapshots WHERE guild_id=? AND ts<?').run(g.id, nowTs() - SNAP_KEEP);
    console.log(`Снимок сервера ${g.name}: ролей ${data.roles.length}, каналов ${data.channels.length}, участников ${data.members?.length ?? '—'}`);
  }
}

/** Разгром идёт сейчас: виновник (по журналу за 3 часа — чтобы отбивавшиеся не сошли за виновников) разрушал в последние 30 минут */
async function recentDamage(client, g) {
  const { entries } = await auditSince(client, g.id, Date.now() - 3 * 3600e3).catch(() => ({ entries: [] }));
  const bad = new Set(findCulprits(entries, client.user.id).culprits);
  return entries.some((e) => bad.has(e.user_id) && DESTRUCTIVE.has(e.action_type) && tsOf(e.id) > Date.now() - 30 * 60_000);
}

/**
 * Виновники — по одному, начиная с того, кто разрушал больше всех. Тот, кто потом отбивался (забанил виновника,
 * удалил созданные им каналы и роли), виновником не считается: такие действия не идут в счёт.
 * Возвращает culprits (id по убыванию вреда) и damage (сколько «настоящих» разрушений у каждого).
 */
function findCulprits(entries, botId) {
  const bad = new Set();
  const count = () => {
    const created = new Set(entries.filter((e) => bad.has(e.user_id) && (e.action_type === T.CHANNEL_CREATE || e.action_type === T.ROLE_CREATE)).map((e) => e.target_id));
    const by = new Map();
    for (const e of entries) {
      if (!DESTRUCTIVE.has(e.action_type) || e.user_id === botId || bad.has(e.target_id) || created.has(e.target_id)) continue;
      by.set(e.user_id, (by.get(e.user_id) ?? 0) + 1);
    }
    return by;
  };
  for (;;) {
    const top = [...count()].filter(([id, n]) => !bad.has(id) && n >= MIN_DAMAGE).sort((a, b) => b[1] - a[1])[0];
    if (!top) break;
    bad.add(top[0]);
  }
  const damage = count();
  return { culprits: [...bad], damage };
}

const snapshotBefore = (guildId, ms) => {
  const r = db.prepare('SELECT ts, data FROM server_snapshots WHERE guild_id=? AND ts<? ORDER BY ts DESC LIMIT 1').get(guildId, Math.floor(ms / 1000));
  return r ? { ts: r.ts, ...JSON.parse(r.data) } : null;
};

/* ---------- роли тем, кто вернулся ---------- */

/** Зашёл на сервер: выдать роли, которые у него были до рейда (запись — одноразовая) */
export async function giveBackRoles(m) {
  if (m.user?.bot || !isAllowedGuild(m.guild?.id)) return;
  for (const { role_id: roleId } of db.prepare('SELECT role_id FROM return_roles WHERE user_id=?').all(m.id)) {
    if (!m.guild.roles.cache.has(roleId)) continue; // роль другого сервера
    try {
      await m.roles.add(roleId, 'Возвращение прежней роли');
      db.prepare('DELETE FROM return_roles WHERE user_id=? AND role_id=?').run(m.id, roleId);
      console.log(`${m.id} вернулся: роль «${m.guild.roles.cache.get(roleId)?.name}» выдана обратно`);
    } catch (e) { console.error(`Возврат роли ${roleId} для ${m.id}: ${e.message}`); }
  }
}

/* ---------- журнал аудита ---------- */

async function auditSince(client, guildId, sinceMs) {
  const out = []; const users = new Map(); let before;
  for (let page = 0; page < 50; page++) {
    const q = new URLSearchParams({ limit: '100' }); if (before) q.set('before', before);
    const r = await client.rest.get(Routes.guildAuditLog(guildId), { query: q });
    for (const u of r.users) users.set(u.id, u.global_name || u.username);
    const e = r.audit_log_entries.filter((x) => tsOf(x.id) >= sinceMs);
    out.push(...e);
    if (r.audit_log_entries.length < 100 || e.length < r.audit_log_entries.length) break;
    before = r.audit_log_entries.at(-1).id;
  }
  return { entries: out.sort((a, b) => tsOf(a.id) - tsOf(b.id)), users };
}
const oldOf = (e) => Object.fromEntries((e.changes ?? []).map((c) => [c.key, c.old_value]));

/* ---------- план ---------- */

async function buildPlan(client, guild, hours, forced) {
  const since = Date.now() - hours * 3600e3;
  const { entries, users } = await auditSince(client, guild.id, since);
  const members = await fetchMembers(guild).catch(() => guild.members.cache);
  const nameOf = (id) => members.get(id)?.displayName ?? db.prepare('SELECT name FROM names WHERE user_id=?').get(id)?.name ?? users.get(id) ?? id;

  // виновник: указанный вручную или тот, кто больше всех разрушал (не меньше MIN_DAMAGE действий)
  const found = findCulprits(entries, client.user.id);
  const damage = found.damage;
  const culprits = forced ? [forced] : found.culprits;
  const bad = new Set(culprits);
  const theirs = entries.filter((e) => bad.has(e.user_id));
  if (!theirs.length) return { empty: true, hours, damage: [...damage].map(([id, n]) => `${nameOf(id)} — ${n}`) };
  const start = tsOf(theirs.find((e) => DESTRUCTIVE.has(e.action_type))?.id ?? theirs[0].id);
  const snap = snapshotBefore(guild.id, start);
  const snapRole = new Map(snap?.roles.map((r) => [r.id, r]) ?? []);
  const snapChan = new Map(snap?.channels.map((c) => [c.id, c]) ?? []);

  const P = {
    guildId: guild.id, hours, start, snapTs: snap?.ts ?? null, culprits: culprits.map((id) => ({ id, name: nameOf(id), n: damage.get(id) ?? 0 })),
    ban: [], cleanup: [], roles: [], channels: [], mapRoles: [], mapChannels: [], unbans: [], add: [], remove: [], later: [], kicks: [], skipped: [],
    parts: new Set(['ban', 'cleanup', 'roles', 'channels', 'order', 'unbans', 'people', 'bot']),
  };
  const bans = await guild.bans.fetch().catch(() => null);
  for (const id of culprits) {
    if (bans?.has(id) || id === guild.ownerId) continue;
    const m = members.get(id);
    if (m && !m.bannable) { P.skipped.push(`${nameOf(id)}: бот не может его забанить (роль выше роли бота)`); continue; }
    P.ban.push({ id, name: nameOf(id) });
  }

  // созданное виновником во время рейда и ещё существующее — мусор
  for (const e of theirs) {
    if (e.action_type === T.CHANNEL_CREATE && guild.channels.cache.has(e.target_id)) P.cleanup.push({ kind: 'channel', id: e.target_id, name: guild.channels.cache.get(e.target_id).name });
    if (e.action_type === T.ROLE_CREATE && guild.roles.cache.has(e.target_id)) P.cleanup.push({ kind: 'role', id: e.target_id, name: guild.roles.cache.get(e.target_id).name });
  }

  // удалённые роли
  for (const e of theirs.filter((x) => x.action_type === T.ROLE_DELETE)) {
    const o = snapRole.get(e.target_id) ?? oldOf(e);
    if (tsOf(e.target_id) >= start) { P.skipped.push(`роль «${o.name}»: создана уже во время рейда`); continue; }
    const same = [...guild.roles.cache.values()].find((r) => norm(r.name) === norm(o.name));
    if (same) { P.mapRoles.push({ oldId: e.target_id, newId: same.id, name: o.name }); continue; }
    P.roles.push({ oldId: e.target_id, name: o.name, color: o.color ?? 0, permissions: String(o.permissions ?? '0'), hoist: !!o.hoist,
      mentionable: !!o.mentionable, unicode_emoji: o.unicode_emoji ?? null, admin: (BigInt(o.permissions ?? 0) & 8n) !== 0n });
  }
  // удалённые каналы (категории — первыми, чтобы каналы встали в них)
  for (const e of theirs.filter((x) => x.action_type === T.CHANNEL_DELETE)) {
    const o = snapChan.get(e.target_id) ?? oldOf(e);
    if (tsOf(e.target_id) >= start) { P.skipped.push(`канал «${o.name}»: создан уже во время рейда`); continue; }
    const same = [...guild.channels.cache.values()].find((c) => c.type === o.type && norm(c.name) === norm(o.name));
    if (same) { P.mapChannels.push({ oldId: e.target_id, newId: same.id, name: o.name }); continue; }
    P.channels.push({ oldId: e.target_id, ...o, id: undefined, overwrites: o.permission_overwrites ?? [], permission_overwrites: undefined });
  }
  P.channels.sort((a, b) => (a.type === 4 ? 0 : 1) - (b.type === 4 ? 0 : 1) || (a.position ?? 0) - (b.position ?? 0) || tsOf(a.oldId) - tsOf(b.oldId));

  // баны и кики виновника
  for (const e of theirs.filter((x) => x.action_type === T.BAN)) {
    if (bad.has(e.target_id) || !bans?.has(e.target_id) || P.unbans.some((u) => u.id === e.target_id)) continue;
    P.unbans.push({ id: e.target_id, name: nameOf(e.target_id) });
  }
  const kicked = new Set(theirs.filter((x) => x.action_type === T.KICK).map((e) => e.target_id));
  P.kicks = [...kicked].filter((id) => !members.has(id)).map((id) => nameOf(id));
  const thrownOut = new Set([...P.unbans.map((u) => u.id), ...kicked]);

  // роли людям
  const deletedRoles = new Set([...P.roles.map((r) => r.oldId), ...P.mapRoles.map((r) => r.oldId)]);
  const botTop = guild.members.me?.roles.highest.position ?? 0;
  const assignable = (id) => deletedRoles.has(id) || (guild.roles.cache.get(id) && !guild.roles.cache.get(id).managed && guild.roles.cache.get(id).position < botTop);
  const roleName = (id) => guild.roles.cache.get(id)?.name ?? snapRole.get(id)?.name ?? P.roles.find((r) => r.oldId === id)?.name ?? id;
  const addedByThem = new Set(); // `${user}:${role}` — выдал виновник
  for (const e of theirs.filter((x) => x.action_type === T.MEMBER_ROLES)) {
    for (const c of e.changes ?? []) if (c.key === '$add') for (const r of c.new_value ?? []) addedByThem.add(`${e.target_id}:${r.id}`);
  }
  if (snap?.members) {
    for (const [uid, had] of snap.members) {
      if (bad.has(uid)) continue;
      const want = had.filter(assignable);
      const m = members.get(uid);
      if (m) {
        for (const r of want) if (!m.roles.cache.has(r)) P.add.push({ user: uid, name: nameOf(uid), role: r, roleName: roleName(r) });
        for (const r of m.roles.cache.keys()) if (!had.includes(r) && addedByThem.has(`${uid}:${r}`) && assignable(r)) P.remove.push({ user: uid, name: nameOf(uid), role: r, roleName: roleName(r) });
      } else if (thrownOut.has(uid) && want.length) P.later.push({ user: uid, name: nameOf(uid), roles: want, roleNames: want.map(roleName) });
    }
  } else {
    // снимка нет — по журналу: до рейда у человека роль была, если виновник начал с того, что её снял
    const first = new Map(); const lastBy = new Map();
    for (const e of entries.filter((x) => x.action_type === T.MEMBER_ROLES)) for (const c of e.changes ?? []) for (const r of c.new_value ?? []) {
      const k = `${e.target_id}:${r.id}`;
      if (bad.has(e.user_id) && !first.has(k)) first.set(k, c.key);
      lastBy.set(k, e.user_id);
    }
    for (const [k, op] of first) {
      const [uid, r] = k.split(':');
      const m = members.get(uid);
      if (!m || bad.has(uid) || !bad.has(lastBy.get(k)) || !assignable(r) || deletedRoles.has(r)) continue; // после рейда роль уже правил кто-то из своих
      if (op === '$remove' && !m.roles.cache.has(r)) P.add.push({ user: uid, name: nameOf(uid), role: r, roleName: roleName(r) });
      if (op === '$add' && m.roles.cache.has(r)) P.remove.push({ user: uid, name: nameOf(uid), role: r, roleName: roleName(r) });
    }
  }
  return P;
}

/* ---------- окно плана ---------- */

const pending = new Map(); // user_id → { plan, ts }
const PARTS = [
  ['ban', '🔨 Забанить виновника'], ['cleanup', '🧹 Удалить созданное виновником'], ['roles', '🎭 Создать удалённые роли'],
  ['channels', '📁 Создать удалённые каналы'], ['order', '↕️ Вернуть порядок ролей и каналов'], ['unbans', '🔓 Снять баны виновника'],
  ['people', '👥 Вернуть роли людям'], ['bot', '⚙️ Переключить настройки бота'],
];
const list = (items, f, max = 12) => items.slice(0, max).map(f).join('\n') + (items.length > max ? `\n… и ещё ${items.length - max}` : '');
const fmt = (ms) => `<t:${Math.floor(ms / 1000)}:f>`;

function planEmbed(P) {
  if (P.empty) {
    return new EmbedBuilder().setColor(C.success).setTitle('🛠️ Починка сервера')
      .setDescription(`За последние ${P.hours} ч массовых удалений и банов не найдено.` +
        (P.damage.length ? `\n\nУдаляли / банили (меньше ${MIN_DAMAGE} раз): ${P.damage.join(', ')}.\nЕсли это и есть виновник — укажите его: \`/repair user:\`.` : ''))
      .setFooter({ text: stamp() });
  }
  const on = (k) => P.parts.has(k);
  const mark = (k) => (on(k) ? '' : ' — *выключено*');
  const f = [];
  f.push({ name: '🕵️ Виновник', value: P.culprits.map((c) => `**${c.name}** (\`${c.id}\`) — разрушительных действий: ${c.n}`).join('\n') +
    `\nНачало: ${fmt(P.start)}\nИсточник: ${P.snapTs ? `снимок сервера от ${fmt(P.snapTs * 1000)}` : '**снимка до рейда нет** — только журнал аудита (без порядка в списке и без того, кто носил удалённые роли)'}` });
  if (P.ban.length) f.push({ name: `🔨 Забанить${mark('ban')}`, value: list(P.ban, (b) => b.name) });
  if (P.cleanup.length) f.push({ name: `🧹 Удалить созданное виновником: ${P.cleanup.length}${mark('cleanup')}`, value: list(P.cleanup, (c) => `${c.kind === 'role' ? '🎭' : '💬'} ${c.name}`) });
  if (P.roles.length) f.push({ name: `🎭 Создать роли: ${P.roles.length}${mark('roles')}`, value: list(P.roles, (r) => `${r.name}${r.admin ? ' ⚠️ администратор' : ''}`, 20) });
  if (P.channels.length) f.push({ name: `📁 Создать каналы: ${P.channels.length}${mark('channels')}`, value: list(P.channels, (c) => `${TYPE[c.type] ?? '•'} ${c.name}`, 20) });
  if (P.mapRoles.length || P.mapChannels.length) f.push({ name: 'Уже созданы заново (бот на них переключится)', value: list([...P.mapRoles, ...P.mapChannels], (x) => x.name) });
  if (P.unbans.length) f.push({ name: `🔓 Снять баны: ${P.unbans.length}${mark('unbans')}`, value: list(P.unbans, (u) => u.name, 15) });
  if (P.add.length || P.remove.length || P.later.length) {
    f.push({ name: `👥 Роли людям${mark('people')}`, value: [
      P.add.length ? `Выдать: **${P.add.length}** (людей: ${new Set(P.add.map((x) => x.user)).size})` : null,
      P.remove.length ? `Снять выданное виновником: **${P.remove.length}**` : null,
      P.later.length ? `Выдать при возвращении на сервер: **${P.later.length}** чел.` : null,
      list([...P.add.map((x) => `+ ${x.roleName} → ${x.name}`), ...P.remove.map((x) => `− ${x.roleName} у ${x.name}`)], (s) => s, 8),
    ].filter(Boolean).join('\n') });
  }
  f.push({ name: `⚙️ Настройки бота${mark('bot')}`, value: 'Права доступа, роль «Отпуск», роль кураторов и панели — на новые роли и каналы' });
  const nope = [
    'сообщения из удалённых каналов',
    ...(P.kicks.length ? [`кикнутых — только по приглашению: ${P.kicks.join(', ')}`] : []),
    ...P.skipped,
  ];
  f.push({ name: 'Не вернуть', value: list(nope, (s) => `• ${s}`, 10) });
  for (const x of f) if (x.value.length > 1024) x.value = `${x.value.slice(0, 1020)}…`;
  return new EmbedBuilder().setColor(C.warn).setTitle('🛠️ Починка сервера — план')
    .setDescription('Проверьте план. Ненужное можно выключить в списке ниже. Ничего не меняется, пока вы не нажмёте «Починить».')
    .addFields(f.slice(0, 25)).setFooter({ text: stamp() });
}

function planComponents(P) {
  if (P.empty) return [];
  const has = { ban: P.ban.length, cleanup: P.cleanup.length, roles: P.roles.length, channels: P.channels.length, order: P.snapTs,
    unbans: P.unbans.length, people: P.add.length + P.remove.length + P.later.length, bot: 1 };
  const opts = PARTS.filter(([k]) => has[k]);
  return [
    new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('rep:parts').setPlaceholder('Что делать')
      .setMinValues(0).setMaxValues(opts.length)
      .addOptions(opts.map(([value, label]) => ({ label, value, default: P.parts.has(value) })))),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('rep:go').setLabel('Починить').setEmoji('🛠️').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('rep:no').setLabel('Закрыть').setEmoji('❌').setStyle(ButtonStyle.Secondary)),
  ];
}

export async function repair(client, i) {
  await i.deferReply(EPH);
  const hours = i.options.getInteger('hours') ?? 24;
  const plan = await buildPlan(client, i.guild, hours, i.options.getUser('user')?.id ?? null);
  if (!plan.empty) pending.set(i.user.id, { plan, ts: Date.now() });
  return i.editReply({ embeds: [planEmbed(plan)], components: planComponents(plan) });
}

export async function handleRepair(client, i) {
  const [, action] = i.customId.split(':');
  if (action === 'no') { pending.delete(i.user.id); return i.update({ content: 'Починка закрыта.', embeds: [], components: [] }); }
  if (!can(i, 'full')) return i.reply({ content: '⛔ Починка сервера — только для «Полного доступа» (ГП или владелец).', ...EPH });
  const saved = pending.get(i.user.id);
  if (!saved || Date.now() - saved.ts > 15 * 60_000) {
    pending.delete(i.user.id);
    return i.update({ content: '⚠️ План устарел — запустите `/repair` заново.', embeds: [], components: [] });
  }
  const P = saved.plan;
  if (action === 'parts') {
    const shown = new Set(i.component.options.map((o) => o.value));
    for (const k of shown) if (i.values.includes(k)) P.parts.add(k); else P.parts.delete(k);
    return i.update({ embeds: [planEmbed(P)], components: planComponents(P) });
  }
  if (action !== 'go') return;
  pending.delete(i.user.id);
  await i.update({ content: '⏳ Чиню сервер… Это может занять несколько минут.', embeds: [], components: [] });
  const r = await applyPlan(client, i.guild, P, i.user.id);
  const e = new EmbedBuilder().setColor(r.errors.length ? C.warn : C.success).setTitle('🛠️ Сервер починен')
    .setDescription([
      r.banned ? `🔨 Забанено: ${r.banned}` : null, r.cleaned ? `🧹 Удалено созданного виновником: ${r.cleaned}` : null,
      r.roles ? `🎭 Ролей создано: ${r.roles}` : null, r.channels ? `📁 Каналов создано: ${r.channels}` : null,
      r.ordered ? '↕️ Порядок ролей и каналов — как в снимке' : null, r.unbanned ? `🔓 Банов снято: ${r.unbanned}` : null,
      r.given || r.taken ? `👥 Ролей выдано: ${r.given}, снято: ${r.taken}` : null,
      r.later ? `⏳ Выдадутся при возвращении: ${r.later} чел.` : null,
      r.bot.length ? `⚙️ Бот: ${r.bot.join('; ')}` : null,
      '', ...(r.todo.length ? ['**Осталось сделать вручную:**', ...r.todo.map((t) => `• ${t}`)] : []),
      ...(r.errors.length ? ['', `**Не получилось (${r.errors.length}):**`, ...r.errors.slice(0, 10).map((t) => `• ${t}`)] : []),
    ].filter((x) => x !== null).join('\n').slice(0, 4000))
    .setFooter({ text: stamp() });
  return i.editReply({ content: '', embeds: [e] }).catch(() => i.followUp({ embeds: [e], ...EPH }).catch(() => {}));
}

/* ---------- выполнение ---------- */

async function applyPlan(client, guild, P, by) {
  const rest = client.rest;
  const on = (k) => P.parts.has(k);
  const r = { banned: 0, cleaned: 0, roles: 0, channels: 0, ordered: false, unbanned: 0, given: 0, taken: 0, later: 0, bot: [], todo: [], errors: [] };
  const err = (what, e) => r.errors.push(`${what}: ${e.message}`);
  const roleMap = new Map(P.mapRoles.map((x) => [x.oldId, x.newId]));
  const chanMap = new Map(P.mapChannels.map((x) => [x.oldId, x.newId]));
  const bad = new Set(P.culprits.map((c) => c.id));
  console.log(`Починка сервера ${guild.name} — запустил ${by}; виновник: ${P.culprits.map((c) => c.id).join(', ')}; части: ${[...P.parts].join(',')}`);

  // 1. остановить виновника
  if (on('ban')) for (const b of P.ban) {
    try { await rest.put(Routes.guildBan(guild.id, b.id), { body: { delete_message_seconds: 0 }, reason: REASON }); r.banned++; } catch (e) { err(`бан ${b.name}`, e); }
  }
  if (on('cleanup')) for (const c of P.cleanup) {
    try { await rest.delete(c.kind === 'role' ? Routes.guildRole(guild.id, c.id) : Routes.channel(c.id), { reason: REASON }); r.cleaned++; } catch (e) { err(`удаление «${c.name}»`, e); }
  }
  // 2. роли
  if (on('roles')) for (const x of P.roles) {
    try {
      const n = await rest.post(Routes.guildRoles(guild.id), { body: { name: x.name, color: x.color, permissions: x.permissions, hoist: x.hoist, mentionable: x.mentionable,
        ...(x.unicode_emoji ? { unicode_emoji: x.unicode_emoji } : {}) }, reason: REASON });
      roleMap.set(x.oldId, n.id); r.roles++;
    } catch (e) { err(`роль «${x.name}»`, e); }
  }
  // 3. каналы
  const members = await fetchMembers(guild).catch(() => guild.members.cache);
  if (on('channels')) for (const c of P.channels) {
    const parent = c.parent_id ? (chanMap.get(c.parent_id) ?? (guild.channels.cache.has(c.parent_id) ? c.parent_id : null)) : null;
    const overwrites = c.overwrites.map((o) => {
      if (o.type === 0) return o.id === guild.id || guild.roles.cache.has(o.id) ? o : roleMap.has(o.id) ? { ...o, id: roleMap.get(o.id) } : null;
      return bad.has(o.id) || !members.has(o.id) ? null : o;
    }).filter(Boolean).map(({ id, type, allow, deny }) => ({ id, type, allow, deny }));
    const base = { name: c.name, type: c.type, parent_id: parent ?? undefined, permission_overwrites: overwrites };
    const extra = c.type === 2 || c.type === 13
      ? { bitrate: c.bitrate, user_limit: c.user_limit, rtc_region: c.rtc_region, video_quality_mode: c.video_quality_mode ?? undefined }
      : { topic: c.topic ?? undefined, nsfw: c.nsfw, rate_limit_per_user: c.rate_limit_per_user ?? 0 };
    if (c.type === 15) Object.assign(extra, { available_tags: c.available_tags ?? [], default_reaction_emoji: c.default_reaction_emoji ?? undefined,
      default_thread_rate_limit_per_user: c.default_thread_rate_limit_per_user, default_sort_order: c.default_sort_order ?? undefined, default_forum_layout: c.default_forum_layout });
    if (c.default_auto_archive_duration && c.type !== 4) extra.default_auto_archive_duration = c.default_auto_archive_duration;
    try {
      let n;
      try { n = await rest.post(Routes.guildChannels(guild.id), { body: { ...base, ...extra }, reason: REASON }); }
      catch { n = await rest.post(Routes.guildChannels(guild.id), { body: base, reason: REASON }); } // например, битрейт выше уровня бустов
      chanMap.set(c.oldId, n.id); r.channels++;
    } catch (e) { err(`канал «${c.name}»`, e); }
  }
  // 4. порядок — по снимку
  if (on('order') && P.snapTs) {
    try { await reorder(guild, snapshotBefore(guild.id, P.start), roleMap, chanMap); r.ordered = true; } catch (e) { err('порядок', e); }
  }
  // 5. баны виновника
  if (on('unbans')) for (const u of P.unbans) {
    try { await rest.delete(Routes.guildBan(guild.id, u.id), { reason: REASON }); r.unbanned++; } catch (e) { err(`разбан ${u.name}`, e); }
  }
  if (r.unbanned || P.kicks.length) r.todo.push('пригласить разбаненных и кикнутых заново — сами они не вернутся');
  // 6. роли людям
  const real = (id) => roleMap.get(id) ?? (guild.roles.cache.has(id) ? id : null);
  if (on('people')) {
    for (const x of P.add) {
      const role = real(x.role); if (!role) continue;
      try { await rest.put(Routes.guildMemberRole(guild.id, x.user, role), { reason: REASON }); r.given++; } catch (e) { err(`${x.roleName} → ${x.name}`, e); }
    }
    for (const x of P.remove) {
      try { await rest.delete(Routes.guildMemberRole(guild.id, x.user, x.role), { reason: REASON }); r.taken++; } catch (e) { err(`снять ${x.roleName} у ${x.name}`, e); }
    }
    const ins = db.prepare('INSERT OR IGNORE INTO return_roles(user_id, role_id) VALUES(?,?)');
    for (const x of P.later) {
      const roles = x.roles.map(real).filter(Boolean);
      for (const role of roles) ins.run(x.user, role);
      if (roles.length) r.later++;
    }
  }
  // 7. настройки бота: старые id → новые
  if (on('bot')) {
    let access = 0; const settings = []; const panels = [];
    for (const [o, n] of roleMap) {
      access += Number(db.prepare('UPDATE OR IGNORE access SET target_id=? WHERE target_id=?').run(n, o).changes);
      db.prepare('DELETE FROM access WHERE target_id=?').run(o);
    }
    const ids = new Map([...roleMap, ...chanMap]);
    for (const s of db.prepare("SELECT k, v FROM settings WHERE k NOT LIKE '%cookie%'").all()) {
      const parts = String(s.v).split(',');
      if (!parts.some((p) => ids.has(p))) continue;
      setSetting(s.k, parts.map((p) => ids.get(p) ?? p).join(','));
      settings.push(s.k);
    }
    for (const [o, n] of chanMap) {
      for (const p of db.prepare('SELECT type FROM panels WHERE channel_id=?').all(o)) {
        try {
          if (await repostPanel(client, p.type, n)) panels.push(p.type);
          else r.todo.push(`панель «${p.type}» поставить заново: \`/setup\` в <#${n}>`);
        } catch (e) { err(`панель ${p.type}`, e); }
      }
    }
    // ветка-панель «Обратной связи» жила внутри удалённого форума
    for (const p of db.prepare("SELECT channel_id FROM panels WHERE type='feedback' AND guild_id=?").all(guild.id)) {
      if (!guild.channels.cache.has(p.channel_id) && !(await client.channels.fetch(p.channel_id).catch(() => null))) r.todo.push('«Обратная связь»: `/setup panel:Обратная связь (форум)` в новом форуме');
    }
    if (access) r.bot.push(`прав доступа: ${access}`);
    if (settings.length) r.bot.push(`настроек: ${settings.length}`);
    if (panels.length) r.bot.push(`панелей: ${panels.length}`);
    notifyAccessChange();
  }
  if (on('roles') && r.roles && !P.snapTs) r.todo.push('поднять новые роли на свои места в «Настройках сервера → Роли» (снимка не было, порядок неизвестен)');
  if (r.roles && P.snapTs) {
    const botTop = guild.members.me?.roles.highest.position ?? 0;
    const snap = snapshotBefore(guild.id, P.start);
    const high = P.roles.filter((x) => (snap.roles.find((s) => s.id === x.oldId)?.position ?? 0) >= botTop);
    if (high.length) r.todo.push(`роли выше роли бота бот поднять не может — поднимите сами: ${high.map((x) => x.name).join(', ')}`);
  }
  console.log(`Починка сервера ${guild.name} готова: ${JSON.stringify({ ...r, errors: r.errors.length, todo: r.todo.length })}`);
  for (const e of r.errors) console.warn('Починка:', e);
  return r;
}

/**
 * Порядок как в снимке: роли (ниже роли бота) и каналы внутри каждой категории. Новые роли / каналы, которых не было
 * в снимке, остаются на своих местах, а «известные» расставляются между ними в порядке снимка.
 */
async function reorder(guild, snap, roleMap, chanMap) {
  await guild.roles.fetch();
  await guild.channels.fetch();
  const back = (map) => new Map([...map].map(([o, n]) => [n, o]));
  const slots = (cur, posOf) => {
    const known = cur.filter((x) => posOf(x) != null).sort((a, b) => posOf(a) - posOf(b));
    let k = 0;
    return cur.map((x) => (posOf(x) != null ? known[k++] : x));
  };
  // роли
  const oldRole = back(roleMap);
  const snapRolePos = new Map(snap.roles.map((r) => [r.id, r.position]));
  const botTop = guild.members.me.roles.highest.position;
  const curRoles = [...guild.roles.cache.values()].filter((r) => r.id !== guild.id && r.position < botTop && r.position > 0)
    .sort((a, b) => a.position - b.position);
  const rolePos = (r) => snapRolePos.get(oldRole.get(r.id) ?? r.id) ?? null;
  const finalRoles = slots(curRoles, rolePos);
  const roleMoves = finalRoles.map((r, n) => ({ role: r.id, position: curRoles[n].position })).filter((x) => guild.roles.cache.get(x.role).position !== x.position);
  if (roleMoves.length) await guild.roles.setPositions(roleMoves);
  // каналы — внутри каждой категории (и отдельно — сами категории и каналы без категории)
  const oldChan = back(chanMap);
  const snapChan = new Map(snap.channels.map((c) => [c.id, c]));
  const chanPos = (c) => snapChan.get(oldChan.get(c.id) ?? c.id)?.position ?? null;
  const groups = new Map();
  for (const c of guild.channels.cache.values()) {
    if (c.isThread()) continue;
    const key = c.parentId ?? 'top';
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const moves = [];
  for (const cur of groups.values()) {
    cur.sort((a, b) => a.rawPosition - b.rawPosition);
    const fin = slots(cur, chanPos);
    // позиции — по порядку внутри группы (в Discord они бывают одинаковыми; так порядок однозначный)
    if (fin.some((c, n) => c.id !== cur[n].id)) fin.forEach((c, n) => moves.push({ channel: c.id, position: n }));
  }
  if (moves.length) await guild.channels.setPositions(moves);
}
