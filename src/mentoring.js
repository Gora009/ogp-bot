import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, LabelBuilder, ModalBuilder, StringSelectMenuBuilder,
  TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
} from 'discord.js';
import { db, getSetting, setSetting } from './db.js';
import { conf } from './config.js';
import { workChanged } from './events.js';
import { deleteAll, destinations, mirrorsOf, editAll, pingIn, sendAll } from './mirror.js';
import { can } from './access.js';
import { C, COLOR, EPH, isOnVacation, isProsecutor, msk, mskDate, nowTs, safeText, sendDM, stamp } from './util.js';

/**
 * Кураторство: руководство назначает куратора новому сотруднику (или сотрудник сам запрашивает куратора),
 * куратор завершает кураторство с результатом. Каждое изменение состояния — новая карточка в канале,
 * старая удаляется (как с жалобами): в канале всегда видно текущее состояние, и упоминание приходит заново.
 */
const OPEN = ['pending', 'active'];
export const STATUS = {
  pending: '⏳ Ожидает начала', active: '🟢 Идёт', done: '✅ Завершено успешно',
  failed: '❌ Завершено неуспешно', refused: '🚫 Отказ куратора', cancelled: '⚪ Отменено',
};
const STATUS_COLOR = { pending: C.warn, active: C.details, done: C.success, failed: C.danger, refused: C.danger, cancelled: C.muted };
/** Срок кураторства по умолчанию (дней) — при назначении и когда куратор сам берёт запрос */
const DEFAULT_DAYS = 3;

// пометки идущего кураторства: истёк срок, куратор ушёл в отпуск — нужно решение руководства
for (const col of ['alert TEXT', 'alert_ts INTEGER', 'closed_by TEXT', 'content TEXT']) {
  try { db.exec(`ALTER TABLE mentorships ADD COLUMN ${col}`); } catch { /* уже есть */ }
}
db.exec(`CREATE TABLE IF NOT EXISTS mentor_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, comment TEXT, status TEXT NOT NULL DEFAULT 'pending',
  created_ts INTEGER, decided_by TEXT, decided_ts INTEGER, reason TEXT, mentorship_id INTEGER);
CREATE INDEX IF NOT EXISTS idx_mentorships_status ON mentorships(status);
CREATE TABLE IF NOT EXISTS mentor_responsible (user_id TEXT PRIMARY KEY);`);

const get = (id) => db.prepare('SELECT * FROM mentorships WHERE id=?').get(id);
const getReq = (id) => db.prepare('SELECT * FROM mentor_requests WHERE id=?').get(id);

/* ---------- настройки (/settings → Сотрудники) ---------- */
/** Ответственные за кураторство: упоминаются, когда кураторство закрыто или требует решения */
export const mentorResponsible = () => db.prepare('SELECT user_id FROM mentor_responsible').all().map((r) => r.user_id);
export function setMentorResponsible(ids) {
  db.prepare('DELETE FROM mentor_responsible').run();
  for (const id of ids) db.prepare('INSERT OR IGNORE INTO mentor_responsible(user_id) VALUES(?)').run(id);
}
/** Роль кураторов: её упоминают в новых запросах, и её участники могут сами взять запрос */
export const mentorRoleId = () => getSetting('mentor_role_id') || null;
export const setMentorRoleId = (id) => setSetting('mentor_role_id', id ?? '');

const responsiblePing = () => mentorResponsible().map((id) => `<@${id}>`).join(' ');
/** Каналы карточек кураторства и запросов на всех серверах (по умолчанию — канал панели «Кураторство») */
const cardChannels = () => destinations('mentoring_cards', 'mentoring');
const requestChannels = () => destinations('mentoring_requests', 'mentoring');

const deny = (i, what = 'Нет прав: кураторами управляет руководство.') => i.reply({ content: `⛔ ${what}`, ...EPH });
const canManage = (i) => can(i, 'mentoring');
const canAct = (i, m) => i.user.id === m.mentor_id || canManage(i);
/** Может взять запрос себе: участник роли кураторов или руководство */
const isCurator = (i) => canManage(i) || (!!mentorRoleId() && !!i.member?.roles?.cache?.has(mentorRoleId()));
const onLeave = (userId) => isOnVacation(userId) || !!db.prepare('SELECT on_leave FROM prosecutors WHERE user_id=?').get(userId)?.on_leave;
const nameIn = async (guild, user) => (await guild?.members.fetch(user.id).catch(() => null))?.displayName ?? user.username;

/* ---------- окна ---------- */
const labelText = (id, label, { style = TextInputStyle.Short, required = true, value, placeholder, max } = {}) => {
  const t = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(required);
  if (value) t.setValue(value);
  if (placeholder) t.setPlaceholder(placeholder);
  if (max) t.setMaxLength(max);
  return new LabelBuilder().setLabel(label).setTextInputComponent(t);
};
const labelUser = (id, label, defaultId) => {
  const u = new UserSelectMenuBuilder().setCustomId(id).setPlaceholder('Выберите участника').setMinValues(1).setMaxValues(1);
  if (defaultId) u.setDefaultUsers(defaultId);
  return new LabelBuilder().setLabel(label).setUserSelectMenuComponent(u);
};
const labelSelect = (id, label, options, placeholder) =>
  new LabelBuilder().setLabel(label).setStringSelectMenuComponent(
    new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).addOptions(options));
const daysInput = (value = DEFAULT_DAYS) => labelText('days', 'Срок кураторства (дней)', { value: String(value), placeholder: '1–60', max: 2 });

/** reqId — назначение по запросу сотрудника (запрос закроется) */
const addModal = (menteeId, reqId = null) =>
  new ModalBuilder().setCustomId(`mnt:addm${reqId ? `:${reqId}` : ''}`).setTitle('Назначить куратора').addLabelComponents(
    labelUser('mentor', 'Куратор'),
    labelUser('mentee', 'Курируемый', menteeId),
    daysInput(),
    labelText('goal', 'Цель / комментарий (необязательно)', { style: TextInputStyle.Paragraph, required: false, max: 500 }));

/* ---------- панель ---------- */
export const mentoringPanelPayload = () => ({
  // как панель «Отпуска и увольнения»; кнопки — в два ряда, чтобы не выходили за карточку
  embeds: [new EmbedBuilder().setColor(C.info).setTitle('🎓 Кураторство').setDescription(
    '**Кураторство:**\nКураторы для новых сотрудников и контроль сроков.\n\n' +
    '**Назначение:**\nКуратора назначают СГП, ЗГП и ГП.\n\n' +
    `**Важно:**\n• Срок кураторства по умолчанию — ${DEFAULT_DAYS} дня\n` +
    '• Завершить кураторство — кнопкой на его карточке')
    .setFooter({ text: stamp() })],
  components: [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('mnt:req').setLabel('Запросить куратора').setEmoji('🙋').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('mnt:add').setLabel('Назначить куратора').setEmoji('🎓').setStyle(ButtonStyle.Primary)),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('mnt:active').setLabel('Активные').setEmoji('📋').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('mnt:mine').setLabel('Мои').setEmoji('👤').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('mnt:instr').setLabel('Инструкция').setEmoji('📖').setStyle(ButtonStyle.Secondary))],
});

/* ---------- карточка кураторства ---------- */
const TITLE = {
  active: '🎓 Кураторство', pending: '🎓 Кураторство', done: '✅ Кураторство завершено успешно',
  failed: '❌ Кураторство завершено неуспешно', refused: '🚫 Куратор отказался', cancelled: '⚪ Кураторство отменено',
};
const ALERT = {
  overdue: (m) => `⏰ **Срок истёк** ${msk(m.end_by)} — куратору нужно завершить кураторство, руководству — продлить или переназначить.`,
  vacation: () => '⚠️ **Куратор в отпуске** — кураторство нужно переназначить или продлить.',
};

/** full — подробно (кнопка «Инфо»); на закрытой карточке в канале — только кто кого курировал */
function cardEmbed(m, full = false) {
  const open = OPEN.includes(m.status);
  // закрытая карточка в канале: кто кого курировал и комментарий при закрытии (отзыв, причина отказа или отмены)
  const lines = !open && !full ? [`**Куратор:** <@${m.mentor_id}>`, `**Курируемый:** <@${m.mentee_id}>`,
    ...(m.result_comment ? [`**Отзыв куратора:** ${safeText(m.result_comment)}`] : []),
    ...(m.refuse_reason ? [`**Причина отказа:** ${safeText(m.refuse_reason)}`] : []),
    ...(m.cancel_reason ? [`**Причина отмены:** ${safeText(m.cancel_reason)}`] : [])] : [
    `**Куратор:** <@${m.mentor_id}>`,
    `**Курируемый:** <@${m.mentee_id}>`,
    open ? `**Срок:** до ${msk(m.end_by)} (<t:${m.end_by}:R>)` : `**Срок был:** ${msk(m.started_ts ?? m.created_ts)} — ${msk(m.end_by)}`,
    ...(m.goal ? [`**Цель:** ${safeText(m.goal)}`] : []),
    ...(m.refuse_reason ? [`**Причина отказа:** ${safeText(m.refuse_reason)}`] : []),
    ...(m.cancel_reason ? [`**Причина отмены:** ${safeText(m.cancel_reason)}`] : []),
    ...(m.result_comment ? [`**Отзыв куратора:** ${safeText(m.result_comment)}`] : []),
    ...(!open && m.closed_by ? [`**${m.status === 'cancelled' ? 'Отменил' : m.status === 'refused' ? 'Отказ оформил' : 'Завершил'}:** <@${m.closed_by}>`] : []),
    ...(m.created_by ? [`**Назначил:** <@${m.created_by}>`] : []),
    ...(open && m.alert && ALERT[m.alert] ? ['', ALERT[m.alert](m)] : []),
  ];
  return new EmbedBuilder().setColor(open && m.alert ? C.warn : STATUS_COLOR[m.status])
    .setTitle(`${TITLE[m.status]} — ${m.mentee_name ?? 'курируемый'}`.slice(0, 256))
    .setDescription(lines.join('\n'))
    .setFooter({ text: `№${m.id} • ${stamp(m.finished_ts ?? m.alert_ts ?? m.started_ts ?? m.created_ts)}` });
}

/** «Инфо» — как «Инфо» жалобы: по три поля в ряд, все даты отдельно */
function infoEmbed(m) {
  const open = OPEN.includes(m.status);
  const closer = { cancelled: 'Отменил', refused: 'Отказ оформил' }[m.status] ?? 'Завершил';
  const e = new EmbedBuilder().setColor(C.details).setTitle(`ℹ️ Кураторство №${m.id}`)
    .setDescription(`**${safeText(m.mentee_name ?? 'Курируемый')}**`)
    .addFields(
      { name: 'Куратор', value: `<@${m.mentor_id}>`, inline: true },
      { name: 'Курируемый', value: `<@${m.mentee_id}>`, inline: true },
      { name: 'Статус', value: open && m.alert ? (m.alert === 'overdue' ? '⚠️ Срок истёк' : '⚠️ Куратор в отпуске') : STATUS[m.status], inline: true },
      { name: 'Назначено', value: msk(m.created_ts), inline: true },
      { name: 'Назначил', value: m.created_by ? `<@${m.created_by}>` : '—', inline: true },
      { name: 'Срок до', value: msk(m.end_by), inline: true },
      { name: 'Начало', value: msk(m.started_ts ?? m.created_ts), inline: true },
      { name: open ? 'Осталось' : 'Закрыто', value: open ? `<t:${m.end_by}:R>` : msk(m.finished_ts), inline: true },
      { name: open ? '​' : closer, value: open ? '​' : m.closed_by ? `<@${m.closed_by}>` : '—', inline: true });
  if (m.goal) e.addFields({ name: 'Цель', value: safeText(m.goal).slice(0, 1024) });
  if (m.refuse_reason) e.addFields({ name: 'Причина отказа', value: safeText(m.refuse_reason).slice(0, 1024) });
  if (m.cancel_reason) e.addFields({ name: 'Причина отмены', value: safeText(m.cancel_reason).slice(0, 1024) });
  if (m.result_comment) e.addFields({ name: 'Отзыв куратора', value: safeText(m.result_comment).slice(0, 1024) });
  return e.setFooter({ text: stamp() });
}

const btn = (id, label, emoji, style) => new ButtonBuilder().setCustomId(id).setLabel(label).setEmoji(emoji).setStyle(style);
function rows(m) {
  if (OPEN.includes(m.status)) {
    return [new ActionRowBuilder().addComponents(
      btn(`mnt:fin:${m.id}`, 'Завершить', '🏁', ButtonStyle.Success),
      btn(`mnt:no:${m.id}`, 'Отказаться', '🚫', ButtonStyle.Secondary),
      btn(`mnt:mg:${m.id}`, 'Управление', '⚙️', ButtonStyle.Secondary))];
  }
  // куратор отказался — курируемому всё ещё нужен куратор
  const info = btn(`mnt:inf:${m.id}`, 'Инфо', 'ℹ️', ButtonStyle.Secondary);
  if (m.status === 'refused') return [new ActionRowBuilder().addComponents(btn(`mnt:readd:${m.mentee_id}`, 'Назначить заново', '➕', ButtonStyle.Primary), info)];
  return [new ActionRowBuilder().addComponents(info)];
}
/** content — текст над карточкой (упоминания); сохраняется, чтобы перерисовка после обновления бота его не стёрла */
const payload = (m) => ({ content: m.content || '', embeds: [cardEmbed(m)], components: rows(m) });

/**
 * Новое состояние — новая карточка: старые копии удаляются, новая уходит во все каналы кураторства
 * с упоминанием тех, кому нужно действовать.
 */
async function postCard(client, m, content = '') {
  db.prepare('UPDATE mentorships SET content=? WHERE id=?').run(content || null, m.id);
  const f = get(m.id);
  const known = mirrorsOf('mnt', f.id).some((x) => x.message_id === f.message_id);
  await deleteAll(client, 'mnt', f.id);
  if (f.message_id && f.channel_id && !known) { // карточка до синхронизации серверов — одна копия
    await (await client.channels.fetch(f.channel_id).catch(() => null))?.messages.delete(f.message_id).catch(() => {});
  }
  const chIds = cardChannels().length ? cardChannels() : [f.channel_id].filter(Boolean);
  const sent = await sendAll(client, chIds, payload(f), { kind: 'mnt', ref: f.id });
  db.prepare('UPDATE mentorships SET channel_id=?, message_id=? WHERE id=?').run(sent[0]?.channelId ?? null, sent[0]?.id ?? null, f.id);
  workChanged(client, f.mentor_id, f.mentee_id);
  return get(f.id);
}
/** Без смены состояния (продлили срок, сняли пометку) — правим карточку на месте */
async function refreshCard(client, m) {
  if (mirrorsOf('mnt', m.id).length) return editAll(client, 'mnt', m.id, payload(m));
  if (!m.channel_id || !m.message_id) return;
  await (await client.channels.fetch(m.channel_id).catch(() => null))?.messages.edit(m.message_id, payload(m)).catch(() => {});
}

/** При запуске перерисовывает карточки идущих кураторств — после обновления бота они сразу в новом виде */
export async function refreshOpenMentorships(client) {
  // идущие и закрытые за последние 30 дней (у закрытых карточка короткая, подробности — в «Инфо»)
  for (const m of db.prepare(`SELECT * FROM mentorships WHERE message_id IS NOT NULL
                              AND (status IN ('pending','active') OR finished_ts >= ?)`).all(nowTs() - 30 * 86400)) {
    await refreshCard(client, m);
  }
}

const instructionRow = () => new ActionRowBuilder().addComponents(btn('mnt:instr', 'Инструкция', '📖', ButtonStyle.Secondary));
/** ЛС куратору о назначении */
const notifyMentor = (client, m) => sendDM(client, m.mentor_id, {
  content: `Вам назначено кураторство над <@${m.mentee_id}> до ${msk(m.end_by)}.`, components: [instructionRow()],
});

/* ---------- назначение ---------- */
/** Общая проверка куратора и курируемого; null — можно */
function invalidPair(mentor, mentee) {
  if (mentor.bot || mentee.bot) return 'Боты не могут участвовать в кураторстве.';
  if (mentor.id === mentee.id) return 'Нельзя назначить человека куратором самому себе.';
  if (onLeave(mentor.id)) return `<@${mentor.id}> сейчас в отпуске — выберите другого куратора.`;
  if (db.prepare(`SELECT 1 FROM mentorships WHERE mentee_id=? AND status IN ('pending','active')`).get(mentee.id)) {
    return `У <@${mentee.id}> уже есть действующий куратор.`;
  }
  return null;
}

async function createMentorship(client, { mentor, mentee, guild, byId, days, goal }) {
  const now = nowTs();
  const r = db.prepare(`INSERT INTO mentorships(mentor_id,mentee_id,created_by,mentor_name,mentor_tag,mentee_name,mentee_tag,
                        goal,created_ts,start_by,end_by,status,started_ts) VALUES(?,?,?,?,?,?,?,?,?,?,?,'active',?)`)
    .run(mentor.id, mentee.id, byId, await nameIn(guild, mentor), mentor.username,
      await nameIn(guild, mentee), mentee.username, goal ?? null, now, now, now + days * 86400, now);
  const m = await postCard(client, get(Number(r.lastInsertRowid)), `<@${mentor.id}>, вам назначено кураторство над <@${mentee.id}>.`);
  if (byId !== mentor.id) await notifyMentor(client, m);
  return m;
}

async function submitAdd(client, i, reqId) {
  if (!canManage(i)) return deny(i);
  const mentor = i.fields.getSelectedUsers('mentor', true).first();
  const mentee = i.fields.getSelectedUsers('mentee', true).first();
  const days = Number(i.fields.getTextInputValue('days'));
  const goal = i.fields.getTextInputValue('goal').trim() || null;
  const bad = invalidPair(mentor, mentee);
  if (bad) return i.reply({ content: bad, ...EPH });
  if (!Number.isInteger(days) || days < 1 || days > 60) return i.reply({ content: 'Срок — целое число дней от 1 до 60.', ...EPH });
  if (!cardChannels().length) return i.reply({ content: 'Панель кураторства не настроена: /setup panel:Кураторство.', ...EPH });

  await i.deferReply(EPH);
  const m = await createMentorship(client, { mentor, mentee, guild: i.guild, byId: i.user.id, days, goal });
  // назначили по запросу этого сотрудника (или по любому его открытому запросу) — запрос закрыт
  const req = (reqId && getReq(reqId)) || db.prepare(`SELECT * FROM mentor_requests WHERE user_id=? AND status='pending'`).get(mentee.id);
  if (req?.status === 'pending' && req.user_id === mentee.id) await closeRequest(client, req, 'assigned', i.user.id, { mentorshipId: m.id });
  return i.editReply(`✅ Кураторство №${m.id} назначено: <@${m.mentor_id}> → <@${m.mentee_id}>, срок ${days} дн.`);
}

/* ---------- запрос куратора ---------- */
const REQ_TITLE = { pending: '🙋 Запрос куратора', taken: '✅ Запрос закрыт — куратор найден', assigned: '✅ Запрос закрыт — куратор назначен',
  rejected: '❌ Запрос отклонён', cancelled: '⚪ Запрос отозван' };
const REQ_COLOR = { pending: C.info, taken: C.success, assigned: C.success, rejected: C.danger, cancelled: C.muted };

function requestEmbed(r) {
  const position = db.prepare('SELECT position FROM prosecutors WHERE user_id=?').get(r.user_id)?.position;
  const m = r.mentorship_id ? get(r.mentorship_id) : null;
  const lines = [
    `**Сотрудник:** <@${r.user_id}>${position ? ` • ${safeText(position)}` : ''}`,
    ...(r.comment ? [`**Комментарий:** ${safeText(r.comment)}`] : []),
    ...(m ? [`**Куратор:** <@${m.mentor_id}> (кураторство №${m.id})`] : []),
    ...(r.status === 'rejected' ? [`**Отклонил:** <@${r.decided_by}>`, ...(r.reason ? [`**Причина:** ${safeText(r.reason)}`] : [])] : []),
  ];
  return new EmbedBuilder().setColor(REQ_COLOR[r.status]).setTitle(REQ_TITLE[r.status]).setDescription(lines.join('\n'))
    .setFooter({ text: `Запрос №${r.id} • ${stamp(r.decided_ts ?? r.created_ts)}` });
}
const requestRows = (r) => (r.status !== 'pending' ? [] : [new ActionRowBuilder().addComponents(
  btn(`mnt:rqt:${r.id}`, 'Стать куратором', '✋', ButtonStyle.Success),
  btn(`mnt:rqa:${r.id}`, 'Назначить', '🎓', ButtonStyle.Primary),
  btn(`mnt:rqx:${r.id}`, 'Отклонить', '✖️', ButtonStyle.Secondary))]);

/** Запрос закрыт — его карточка заменяется итоговой (без упоминаний и кнопок) */
async function closeRequest(client, r, status, byId, { mentorshipId = null, reason = null } = {}) {
  db.prepare('UPDATE mentor_requests SET status=?, decided_by=?, decided_ts=?, mentorship_id=?, reason=? WHERE id=? AND status=\'pending\'')
    .run(status, byId, nowTs(), mentorshipId, reason, r.id);
  const f = getReq(r.id);
  await deleteAll(client, 'mreq', f.id);
  await sendAll(client, requestChannels(), { embeds: [requestEmbed(f)], components: [] }, { kind: 'mreq', ref: f.id });
  return f;
}

const requestModal = () => new ModalBuilder().setCustomId('mnt:reqm').setTitle('Запросить куратора').addLabelComponents(
  labelText('comment', 'Комментарий (необязательно)', {
    style: TextInputStyle.Paragraph, required: false, max: 500, placeholder: 'Например: когда удобно, что нужно разобрать',
  }));

function requestBlocked(userId) {
  if (!isProsecutor(userId)) return 'Запросить куратора могут сотрудники Прокуратуры.';
  if (db.prepare(`SELECT 1 FROM mentorships WHERE mentee_id=? AND status IN ('pending','active')`).get(userId)) return 'У вас уже есть куратор.';
  if (db.prepare(`SELECT 1 FROM mentor_requests WHERE user_id=? AND status='pending'`).get(userId)) return 'Ваш запрос уже ждёт куратора.';
  if (!requestChannels().length) return 'Панель кураторства не настроена: /setup panel:Кураторство.';
  return null;
}

async function submitRequest(client, i) {
  const why = requestBlocked(i.user.id);
  if (why) return i.reply({ content: why, ...EPH });
  await i.deferReply(EPH);
  const r = db.prepare('INSERT INTO mentor_requests(user_id,comment,created_ts) VALUES(?,?,?)')
    .run(i.user.id, i.fields.getTextInputValue('comment').trim() || null, nowTs());
  const req = getReq(Number(r.lastInsertRowid));
  const role = mentorRoleId();
  await sendAll(client, requestChannels(), (ch) => ({
    content: (role ? pingIn(ch, [role]) : '') || responsiblePing() || undefined,
    embeds: [requestEmbed(req)], components: requestRows(req),
  }), { kind: 'mreq', ref: req.id });
  return i.editReply('✅ Запрос отправлен. Когда куратор возьмёт его, придёт сообщение.');
}

async function takeRequest(client, i, r) {
  if (!isCurator(i)) return deny(i, 'Взять запрос могут кураторы и руководство.');
  const bad = invalidPair(i.user, { id: r.user_id, bot: false });
  if (bad) return i.reply({ content: bad.replace(`<@${i.user.id}> сейчас в отпуске`, 'Вы сейчас в отпуске'), ...EPH });
  await i.deferUpdate();
  const mentee = await client.users.fetch(r.user_id);
  const m = await createMentorship(client, { mentor: i.user, mentee, guild: i.guild, byId: i.user.id, days: DEFAULT_DAYS });
  await closeRequest(client, r, 'taken', i.user.id, { mentorshipId: m.id });
  await sendDM(client, r.user_id, { content: `Ваш запрос принят: куратор — <@${m.mentor_id}>, срок до ${msk(m.end_by)}.` });
}

async function submitRejectRequest(client, i, r) {
  const self = i.user.id === r.user_id;
  if (!self && !canManage(i)) return deny(i, 'Отклонить запрос может руководство.');
  const reason = self ? null : i.fields.getTextInputValue('reason').trim();
  await i.deferReply(EPH);
  await closeRequest(client, r, self ? 'cancelled' : 'rejected', i.user.id, { reason });
  if (!self) await sendDM(client, r.user_id, { content: `Ваш запрос куратора отклонён.${reason ? `\nПричина: ${reason}` : ''}` });
  return i.editReply(self ? 'Запрос отозван.' : 'Запрос отклонён.');
}

/* ---------- действия по кураторству ---------- */
function refuseModal(m) {
  return new ModalBuilder().setCustomId(`mnt:nom:${m.id}`).setTitle('Отказ от кураторства').addLabelComponents(
    labelText('reason', 'Причина отказа', { style: TextInputStyle.Paragraph, max: 500, placeholder: 'Почему вы отказываетесь' }));
}

/** Закрыть кураторство с итогом и выложить итоговую карточку с упоминанием ответственных */
async function close(client, m, fields, byId) {
  const set = Object.keys(fields).map((k) => `${k}=?`).join(', ');
  db.prepare(`UPDATE mentorships SET ${set}, finished_ts=?, closed_by=?, alert=NULL WHERE id=?`).run(...Object.values(fields), nowTs(), byId, m.id);
  return postCard(client, get(m.id), responsiblePing());
}
/**
 * Увольнение: уходит куратор — «отказ» (на карточке кнопка «Назначить заново»), уходит курируемый — «отменено».
 * byId — руководитель, одобривший увольнение.
 */
export function closeForLeave(client, m, who, byId) {
  return who === 'mentor'
    ? close(client, m, { status: 'refused', refuse_reason: 'Куратор уволился' }, byId)
    : close(client, m, { status: 'cancelled', cancel_reason: 'Курируемый уволился' }, byId);
}

async function submitRefuse(client, i, id) {
  const m = get(id);
  if (!m || !OPEN.includes(m.status)) return i.reply({ content: 'Это кураторство уже не активно.', ...EPH });
  if (!canAct(i, m)) return deny(i, 'Отказаться может куратор или руководство.');
  await i.deferReply(EPH);
  await close(client, m, { status: 'refused', refuse_reason: i.fields.getTextInputValue('reason').trim() }, i.user.id);
  return i.editReply(`✅ Кураторство №${m.id} закрыто отказом. Назначить нового куратора — кнопкой на карточке.`);
}

const finishModal = (m) =>
  new ModalBuilder().setCustomId(`mnt:finm:${m.id}`).setTitle('Завершение кураторства').addLabelComponents(
    labelSelect('result', 'Результат', [
      { label: 'Успешно', value: 'done', emoji: '✅' }, { label: 'Неуспешно', value: 'failed', emoji: '❌' },
    ], 'Выберите результат'),
    labelText('review', 'Отзыв о курируемом', { style: TextInputStyle.Paragraph, required: false, max: 800 }));

async function submitFinish(client, i, id) {
  const m = get(id);
  if (!m || !OPEN.includes(m.status)) return i.reply({ content: 'Кураторство уже не активно.', ...EPH });
  if (!canAct(i, m)) return deny(i, 'Завершить может куратор или руководство.');
  await i.deferReply(EPH);
  const status = i.fields.getStringSelectValues('result')[0] === 'done' ? 'done' : 'failed';
  await close(client, m, { status, result_comment: i.fields.getTextInputValue('review').trim() || null }, i.user.id);
  return i.editReply(status === 'done' ? '✅ Кураторство завершено успешно.' : '❌ Кураторство завершено неуспешно.');
}

/* ---------- управление (руководство): продлить, переназначить, отменить ---------- */
const manageRows = (m) => [new ActionRowBuilder().addComponents(
  btn(`mnt:exte:${m.id}`, 'Продлить срок', '⏰', ButtonStyle.Secondary),
  btn(`mnt:re:${m.id}`, 'Переназначить', '🔄', ButtonStyle.Secondary),
  btn(`mnt:cx:${m.id}`, 'Отменить', '🗑️', ButtonStyle.Danger))];

const extendModal = (m) =>
  new ModalBuilder().setCustomId(`mnt:extm:${m.id}`).setTitle('Продлить срок кураторства').addLabelComponents(
    labelText('hours', 'Продлить на (часов)', { placeholder: 'Например: 24', max: 3 }));

async function submitExtend(client, i, id) {
  if (!canManage(i)) return deny(i, 'Продлевать сроки может руководство.');
  const m = get(id);
  const h = Number(i.fields.getTextInputValue('hours'));
  if (!m || !OPEN.includes(m.status)) return i.reply({ content: 'Кураторство уже не активно.', ...EPH });
  if (!Number.isInteger(h) || h < 1 || h > 336) return i.reply({ content: 'Укажите целое число часов от 1 до 336.', ...EPH });
  await i.deferReply(EPH);
  // истёкший срок продлевается от текущего момента, иначе он сразу снова окажется истёкшим
  db.prepare('UPDATE mentorships SET end_by=MAX(end_by, ?)+?, reminded=0 WHERE id=?').run(nowTs(), h * 3600, m.id);
  const f = get(m.id);
  if (f.alert === 'overdue') { // пометка «срок истёк» снята — новая карточка, куратору снова упоминание
    db.prepare('UPDATE mentorships SET alert=NULL, alert_ts=NULL WHERE id=?').run(m.id);
    await postCard(client, get(m.id), `<@${f.mentor_id}>, срок кураторства над <@${f.mentee_id}> продлён до ${msk(f.end_by)}.`);
  } else await refreshCard(client, f);
  return i.editReply(`✅ Срок продлён на ${h} ч — до ${msk(f.end_by)}.`);
}

const reassignModal = (m) =>
  new ModalBuilder().setCustomId(`mnt:rem:${m.id}`).setTitle('Переназначить куратора').addLabelComponents(
    labelUser('mentor', 'Новый куратор'),
    daysInput(Math.min(60, Math.max(1, Math.ceil((m.end_by - nowTs()) / 86400)))),
    labelText('reason', 'Причина (необязательно)', { style: TextInputStyle.Paragraph, required: false, max: 500 }));

async function submitReassign(client, i, id) {
  if (!canManage(i)) return deny(i, 'Переназначать может руководство.');
  const m = get(id);
  if (!m || !OPEN.includes(m.status)) return i.reply({ content: 'Это кураторство уже не активно.', ...EPH });
  const user = i.fields.getSelectedUsers('mentor', true).first();
  const days = Number(i.fields.getTextInputValue('days'));
  const reason = i.fields.getTextInputValue('reason').trim();
  if (user.bot) return i.reply({ content: 'Бот не может быть куратором.', ...EPH });
  if (user.id === m.mentor_id) return i.reply({ content: `<@${user.id}> уже ведёт это кураторство.`, ...EPH });
  if (user.id === m.mentee_id) return i.reply({ content: 'Курируемый не может стать своим куратором.', ...EPH });
  if (!Number.isInteger(days) || days < 1 || days > 60) return i.reply({ content: 'Срок — целое число дней от 1 до 60.', ...EPH });
  if (onLeave(user.id)) return i.reply({ content: `<@${user.id}> сейчас в отпуске — выберите другого куратора.`, ...EPH });

  await i.deferReply(EPH);
  const now = nowTs();
  db.prepare(`UPDATE mentorships SET mentor_id=?, mentor_name=?, mentor_tag=?, status='active', started_ts=?,
              start_by=?, end_by=?, reminded=0, alert=NULL, alert_ts=NULL WHERE id=?`)
    .run(user.id, await nameIn(i.guild, user), user.username, now, now, now + days * 86400, m.id);
  const f = await postCard(client, get(m.id), `<@${user.id}>, вам передано кураторство над <@${m.mentee_id}>.`);
  await notifyMentor(client, f);
  workChanged(client, m.mentor_id); // у прежнего куратора кураторство ушло
  await sendDM(client, m.mentor_id, { content: `Кураторство над <@${m.mentee_id}> передано <@${user.id}>.${reason ? `\nПричина: ${reason}` : ''}` });
  return i.editReply(`✅ Кураторство переназначено: <@${m.mentor_id}> → <@${user.id}>.`);
}

const cancelModal = (m) =>
  new ModalBuilder().setCustomId(`mnt:cxm:${m.id}`).setTitle('Отмена кураторства').addLabelComponents(
    labelText('reason', 'Причина отмены', { style: TextInputStyle.Paragraph, max: 500, placeholder: 'Почему кураторство отменяется' }));

async function submitCancel(client, i, id) {
  if (!canManage(i)) return deny(i, 'Отменять может руководство.');
  const m = get(id);
  if (!m || !OPEN.includes(m.status)) return i.reply({ content: 'Это кураторство уже не активно.', ...EPH });
  await i.deferReply(EPH);
  await close(client, m, { status: 'cancelled', cancel_reason: i.fields.getTextInputValue('reason').trim() }, i.user.id);
  return i.editReply(`✅ Кураторство над <@${m.mentee_id}> отменено.`);
}

/* ---------- мои кураторства, инструкция ---------- */
function mine(i) {
  const list = db.prepare('SELECT * FROM mentorships WHERE mentor_id=? OR mentee_id=? ORDER BY created_ts DESC LIMIT 15')
    .all(i.user.id, i.user.id);
  const req = db.prepare(`SELECT * FROM mentor_requests WHERE user_id=? AND status='pending'`).get(i.user.id);
  if (!list.length && !req) return i.reply({ content: 'У вас нет кураторств.', ...EPH });
  const text = [
    ...(req ? [`• Запрос куратора №${req.id} ждёт куратора`] : []),
    ...list.map((m) => (m.mentor_id === i.user.id
      ? `• **№${m.id}** — вы куратор → <@${m.mentee_id}> — ${STATUS[m.status]} — до ${mskDate(m.end_by)}`
      : `• **№${m.id}** — ваш куратор: <@${m.mentor_id}> — ${STATUS[m.status]} — до ${mskDate(m.end_by)}`)),
  ].join('\n');
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLOR).setTitle('📋 Мои кураторства').setDescription(text).setFooter({ text: stamp() })], ...EPH });
}

function instruction(i) {
  const text = getSetting('mentor_instruction');
  const edit = can(i, 'mentoring_text')
    ? [new ActionRowBuilder().addComponents(btn('mnt:instedit', 'Изменить текст', '✏️', ButtonStyle.Secondary))] : [];
  return i.reply({
    embeds: [new EmbedBuilder().setColor(C.info).setTitle('📖 Инструкция по кураторству')
      .setDescription(text || 'Инструкция пока не заполнена.').setFooter({ text: stamp() })],
    components: edit, ...EPH,
  });
}

/* ---------- роутер ---------- */
export async function handleMentoring(client, i) {
  const [, action, arg] = i.customId.split(':');
  const id = Number(arg);

  if (action === 'req') {
    const why = requestBlocked(i.user.id);
    return why ? i.reply({ content: why, ...EPH }) : i.showModal(requestModal());
  }
  if (action === 'reqm') return submitRequest(client, i);
  if (action === 'add') return canManage(i) ? i.showModal(addModal()) : deny(i);
  if (action === 'readd') return canManage(i) ? i.showModal(addModal(arg)) : deny(i);
  if (action === 'addm') return submitAdd(client, i, arg ? id : null);
  if (action === 'active') return i.reply({ ...activeView(i), ...EPH });
  if (action === 'actp') return i.update(activeView(i, id));
  if (action === 'mine') return mine(i);
  if (action === 'instr') return instruction(i);
  if (action === 'instedit' || action === 'instm') {
    if (!can(i, 'mentoring_text')) return deny(i, 'Менять инструкцию может Генеральный прокурор.');
    if (action === 'instedit') {
      return i.showModal(new ModalBuilder().setCustomId('mnt:instm').setTitle('Инструкция по кураторству').addLabelComponents(
        labelText('text', 'Текст инструкции', { style: TextInputStyle.Paragraph, max: 4000, value: getSetting('mentor_instruction') || undefined })));
    }
    setSetting('mentor_instruction', i.fields.getTextInputValue('text').trim());
    return i.reply({ content: '✅ Текст инструкции обновлён.', ...EPH });
  }

  // --- запросы куратора ---
  if (['rqt', 'rqa', 'rqx', 'rqxm'].includes(action)) {
    const r = getReq(id);
    if (!r || r.status !== 'pending') {
      return i.isFromMessage?.() && action !== 'rqxm' ? i.update({ embeds: r ? [requestEmbed(r)] : [], components: [] })
        : i.reply({ content: 'Запрос уже закрыт.', ...EPH });
    }
    if (action === 'rqt') return takeRequest(client, i, r);
    if (action === 'rqa') return canManage(i) ? i.showModal(addModal(r.user_id, r.id)) : deny(i);
    if (action === 'rqx') {
      if (i.user.id === r.user_id) return submitRejectRequest(client, i, r); // сам сотрудник — отзывает
      if (!canManage(i)) return deny(i, 'Отклонить запрос может руководство.');
      return i.showModal(new ModalBuilder().setCustomId(`mnt:rqxm:${r.id}`).setTitle('Отклонить запрос').addLabelComponents(
        labelText('reason', 'Причина', { style: TextInputStyle.Paragraph, max: 500 })));
    }
    return submitRejectRequest(client, i, r);
  }

  if (action === 'nom') return submitRefuse(client, i, id);
  if (action === 'finm') return submitFinish(client, i, id);
  if (action === 'extm') return submitExtend(client, i, id);
  if (action === 'rem') return submitReassign(client, i, id);
  if (action === 'cxm') return submitCancel(client, i, id);

  const m = action === 'pick' ? get(Number(i.values[0])) : get(id);
  if (!m) return i.reply({ content: 'Кураторство не найдено.', ...EPH });
  // подробности — и у закрытого кураторства
  if (action === 'inf') return i.reply({ embeds: [infoEmbed(m)], components: canManage(i) && OPEN.includes(m.status) ? manageRows(m) : [], ...EPH });
  if (!OPEN.includes(m.status)) {
    // карточка устарела (закрыли, пока она висела) — на карточке показываем итог
    return i.isFromMessage?.() && action !== 'pick' && mirrorsOf('mnt', m.id).some((x) => x.message_id === i.message.id)
      ? i.update(payload(m)) : i.reply({ content: 'Это кураторство уже закрыто.', ...EPH });
  }
  if (action === 'mg' || action === 'pick') {
    if (!canManage(i)) return deny(i, 'Управлять кураторствами может руководство.');
    return i.reply({ embeds: [infoEmbed(m)], components: manageRows(m), ...EPH });
  }
  if (action === 'exte') return canManage(i) ? i.showModal(extendModal(m)) : deny(i, 'Продлевать сроки может руководство.');
  if (action === 're') return canManage(i) ? i.showModal(reassignModal(m)) : deny(i, 'Переназначать может руководство.');
  if (action === 'cx') return canManage(i) ? i.showModal(cancelModal(m)) : deny(i, 'Отменять может руководство.');
  if (action === 'no') return canAct(i, m) ? i.showModal(refuseModal(m)) : deny(i, 'Отказаться может куратор или руководство.');
  if (action === 'fin') return canAct(i, m) ? i.showModal(finishModal(m)) : deny(i, 'Завершить может куратор или руководство.');
  // старые кнопки «Инфо» на карточках до обновления
}

/* ---------- активные кураторства: кнопка на панели и /curators ---------- */
const PER_PAGE = 8;
function activeView(i, page = 0) {
  const list = db.prepare(`SELECT * FROM mentorships WHERE status IN ('active','pending')
                           ORDER BY alert IS NULL, end_by LIMIT 200`).all();
  const waiting = db.prepare(`SELECT COUNT(*) n FROM mentor_requests WHERE status='pending'`).get().n;
  const pages = Math.max(1, Math.ceil(list.length / PER_PAGE));
  page = Math.min(Math.max(page, 0), pages - 1);
  const shown = list.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
  const mark = (m) => (m.alert === 'overdue' ? '⏰ ' : m.alert === 'vacation' ? '⚠️ ' : '');
  const e = new EmbedBuilder().setColor(C.success).setTitle(`📋 Активные кураторства: ${list.length}`)
    .setDescription([
      ...shown.map((m) => `${mark(m)}**№${m.id}** <@${m.mentor_id}> → <@${m.mentee_id}> — до ${mskDate(m.end_by)}`),
      ...(list.length ? [] : ['Сейчас нет действующих кураторств.']),
      ...(waiting ? ['', `Запросов ждут куратора: **${waiting}**`] : []),
    ].join('\n'))
    .setFooter({ text: pages > 1 ? `Стр. ${page + 1}/${pages} • ${stamp()}` : stamp() });
  const components = [];
  if (canManage(i) && shown.length) {
    components.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId('mnt:pick').setPlaceholder('Управление кураторством…').addOptions(
        shown.map((m) => ({
          label: `№${m.id} ${m.mentee_name ?? ''}`.slice(0, 100), value: String(m.id),
          description: `Куратор: ${m.mentor_name ?? '—'} • до ${mskDate(m.end_by)}`.slice(0, 100),
        })))));
  }
  if (pages > 1) {
    components.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`mnt:actp:${page - 1}`).setLabel('◀ Назад').setStyle(ButtonStyle.Secondary).setDisabled(page <= 0),
      new ButtonBuilder().setCustomId(`mnt:actp:${page + 1}`).setLabel('Вперёд ▶').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1)));
  }
  return { embeds: [e], components };
}
export const showActive = (client, i) => i.reply({ ...activeView(i), ...EPH });
export const curators = showActive;

/* ---------- раз в минуту: напоминание, истёкший срок, куратор в отпуске ---------- */
/**
 * Куратора бот сам не снимает: кураторство идёт в игре, а бот видит только нажатия кнопок — «неактивный» по боту
 * куратор может работать. Вместо этого кураторство помечается, карточка выходит заново с упоминанием куратора
 * и ответственных, и руководство решает: продлить, переназначить или отменить.
 *  • за сутки до конца — ЛС куратору;
 *  • срок истёк — «⏰ Срок истёк»;
 *  • куратор ушёл в отпуск — «🏖️ Куратор в отпуске» (вернулся раньше срока — пометка снимается).
 */
export async function checkMentoring(client) {
  if (!conf.automation()) return; // автоматика выключена в /settings
  const now = nowTs();
  for (const m of db.prepare(`SELECT * FROM mentorships WHERE status IN ('pending','active') AND reminded=0 AND end_by>? AND end_by<=?`)
    .all(now, now + 86400)) {
    db.prepare('UPDATE mentorships SET reminded=1 WHERE id=?').run(m.id);
    await sendDM(client, m.mentor_id, { content: `Кураторство над <@${m.mentee_id}> заканчивается ${msk(m.end_by)} — осталось меньше суток.` });
  }
  for (const m of db.prepare(`SELECT * FROM mentorships WHERE status IN ('pending','active')`).all()) {
    const away = onLeave(m.mentor_id);
    let alert = m.alert;
    if (away && m.alert !== 'vacation') alert = 'vacation';
    else if (!away && m.alert === 'vacation') alert = m.end_by <= now ? 'overdue' : null;
    else if (!m.alert && m.end_by <= now) alert = 'overdue';
    if (alert === m.alert) continue;
    db.prepare('UPDATE mentorships SET alert=?, alert_ts=? WHERE id=?').run(alert, alert ? now : null, m.id);
    const f = get(m.id);
    if (!alert) { await refreshCard(client, f); continue; } // куратор вернулся — молча снимаем пометку
    const who = alert === 'overdue' ? `<@${f.mentor_id}> ${responsiblePing()}` : responsiblePing();
    await postCard(client, f, who.trim());
    if (alert === 'overdue') console.log(`Кураторство №${f.id}: срок истёк`);
    else console.log(`Кураторство №${f.id}: куратор в отпуске`);
  }
}
