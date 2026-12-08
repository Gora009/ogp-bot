import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, EmbedBuilder, GatewayIntentBits, MessageFlags, ModalBuilder,
  TextDisplayBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { db } from './db.js';
import { onWorkChange } from './events.js';
import {
  C, COLOR, EPH, fetchMembers, fitLines, isProsecutor, mskDate, nowTs, parseDate, safeText, sendDM, stamp,
} from './util.js';
import { can, isLeader, roleIdsWith } from './access.js';
import { destinations, editAll, mirrorsOf, pingIn, sendAll } from './mirror.js';
import { conf } from './config.js';
import { rankById, rankOfMember } from './hierarchy.js';
import { setHandoverHook, workBlock, workLines } from './workload.js';

export const VAC_STATUS = { pending: '⏳ На рассмотрении', approved: '✅ Одобрен', rejected: '❌ Отклонён', cancelled: '🚫 Отменён' };
const range = (v) => `${mskDate(v.start_ts)} — ${mskDate(v.end_ts)}`;
const getVac = (id) => db.prepare('SELECT * FROM vacations WHERE id=?').get(id);

/* ---------- панель «Отпуска и увольнения» ---------- */
export const vacationsPanelPayload = () => ({
  embeds: [new EmbedBuilder().setColor(C.info).setTitle('🏖️ Отпуска и увольнения').setDescription(
    '**Отпуск:**\nНажмите кнопку для подачи заявки на отпуск.\n\n' +
    '**Увольнение:**\nНажмите кнопку для подачи заявления на увольнение.\n\n' +
    '**Важно:**\n• Заявки должны быть одобрены СГП, ЗГП или ГП\n' +
    '• Во время отпуска вам не будут назначаться жалобы').setFooter({ text: stamp() })],
  components: [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('vac:new').setLabel('Подать заявку на отпуск').setEmoji('🏖️').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('vac:mine').setLabel('Мои отпуска').setEmoji('📋').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('res:new').setLabel('Заявление на увольнение').setEmoji('📄').setStyle(ButtonStyle.Danger))],
});

const requestEmbed = (v) =>
  new EmbedBuilder().setColor(COLOR).setTitle('🏖️ Заявка на отпуск')
    // руководство видит работу сотрудника ещё до решения: жалобы, кураторство, дела
    .setDescription(`**Сотрудник:** <@${v.user_id}>\n**Период:** ${range(v)}\n**Причина:** ${safeText(v.reason || '—')}` + workBlock(v.user_id))
    .setFooter({ text: stamp(v.created_ts) });

const decidedEmbed = (v) => {
  if (v.status === 'cancelled') {
    const who = v.cancelled_by ? (v.cancelled_by === v.user_id ? 'сам сотрудник' : `<@${v.cancelled_by}>`) : 'руководство';
    return new EmbedBuilder().setColor(C.muted).setTitle('🚫 Отпуск отменён')
      .setDescription(`**Сотрудник:** <@${v.user_id}>\n**Период:** ${range(v)}\n\n**Отменил:** ${who}`)
      .setFooter({ text: stamp(v.cancelled_ts ?? nowTs()) });
  }
  const ok = v.status === 'approved';
  return new EmbedBuilder().setColor(ok ? C.success : C.danger)
    .setTitle(ok ? '✅ Заявка одобрена' : '❌ Заявка отклонена')
    .setDescription(
      `**Сотрудник:** <@${v.user_id}>\n**Период:** ${range(v)}\n\n` +
      `**${ok ? 'Одобрил' : 'Отклонил'}:** <@${v.decided_by}>` +
      (ok ? '' : `\n**Причина:** ${safeText(v.reject_reason)}`) +
      (ok && v.handover ? `\n\n**Жалобы переданы при начале отпуска:**\n${v.handover}` : '') +
      (ok && v.keep_work ? '\n\n⏸️ Жалобы на время отпуска остаются за сотрудником.' : ''))
    .setFooter({ text: stamp(v.decided_ts) });
};

/* ---------- подача заявки ---------- */
const input = (id, label, placeholder, style, required, value, max = 1000) => {
  const t = new TextInputBuilder().setCustomId(id).setLabel(label).setPlaceholder(placeholder)
    .setStyle(style).setRequired(required).setMaxLength(max);
  if (value) t.setValue(value);
  return new ActionRowBuilder().addComponents(t);
};

export const vacationModal = () =>
  new ModalBuilder().setCustomId('vac:subm').setTitle('Заявка на отпуск').addComponents(
    input('start', 'Дата начала (ДД.ММ.ГГГГ)', '01.01.2025', TextInputStyle.Short, true),
    input('end', 'Дата окончания (ДД.ММ.ГГГГ)', '07.01.2025', TextInputStyle.Short, true),
    input('reason', 'Причина (необязательно)', 'Личные обстоятельства', TextInputStyle.Paragraph, false, undefined, 500));

/** /vacation — открывает ту же форму, что и кнопка на панели */
export const vacation = (client, i) => i.showModal(vacationModal());

async function submitVacation(client, i) {
  if (!isProsecutor(i.user.id)) return i.reply({ content: 'Вы не зарегистрированы как прокурор.', ...EPH });
  const s = parseDate(i.fields.getTextInputValue('start'));
  const e = parseDate(i.fields.getTextInputValue('end'));
  if (s == null || e == null) return i.reply({ content: 'Даты указываются в формате ДД.ММ.ГГГГ.', ...EPH });
  const endTs = e + 86400 - 1; // конец дня включительно
  if (endTs < nowTs()) return i.reply({ content: 'Отпуск не может закончиться в прошлом.', ...EPH });
  if (endTs < s) return i.reply({ content: 'Дата окончания раньше даты начала.', ...EPH });
  const overlap = db.prepare(`SELECT 1 FROM vacations WHERE user_id=? AND status IN ('pending','approved')
                              AND start_ts<=? AND end_ts>=?`).get(i.user.id, endTs, s);
  if (overlap) return i.reply({ content: 'У вас уже есть заявка или отпуск на этот период.', ...EPH });
  const chIds = destinations('requests', 'vacations');
  if (!chIds.length) return i.reply({ content: 'Панель отпусков не настроена: /setup panel:Отпуска и увольнения.', ...EPH });

  // без ответа «Заявка отправлена»: форма просто закрывается, заявка появляется в канале
  await (i.isFromMessage() ? i.deferUpdate() : i.deferReply(EPH));
  const reason = i.fields.getTextInputValue('reason').trim() || null;
  const r = db.prepare('INSERT INTO vacations(user_id,start_ts,end_ts,reason,created_ts) VALUES(?,?,?,?,?)')
    .run(i.user.id, s, endTs, reason, nowTs());
  const v = getVac(Number(r.lastInsertRowid));
  const sent = await sendAll(client, chIds, (ch) => ({
    content: pingIn(ch, roleIdsWith('approve')) || undefined,
    embeds: [requestEmbed(v)],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`vac:ok:${v.id}`).setLabel('Одобрить').setEmoji('✅').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`vac:no:${v.id}`).setLabel('Отклонить').setEmoji('❌').setStyle(ButtonStyle.Danger))],
  }), { kind: 'vac', ref: v.id });
  if (sent[0]) db.prepare('UPDATE vacations SET channel_id=?, message_id=? WHERE id=?').run(sent[0].channelId, sent[0].id, v.id);
  if (!i.isFromMessage()) await i.deleteReply().catch(() => {}); // /vacation: убираем «бот думает…»
}

/**
 * «Мои отпуска»: каждый действующий отпуск — строкой, под ним кнопка «Отменить отпуск»; ниже — история.
 * После отмены окно обновляется на месте.
 */
function myView(userId, note = '') {
  const rows = db.prepare('SELECT * FROM vacations WHERE user_id=? ORDER BY start_ts DESC LIMIT 25').all(userId);
  const isOpen = (v) => ['pending', 'approved'].includes(v.status) && v.end_ts >= nowTs();
  const open = rows.filter(isOpen).slice(0, 10);
  const past = rows.filter((v) => !open.includes(v)).slice(0, 15);
  const line = (v) => `${range(v)} — ${VAC_STATUS[v.status]}${v.reject_reason ? ` (${safeText(v.reject_reason)})` : ''}`;
  const c = new ContainerBuilder().setAccentColor(COLOR).addTextDisplayComponents(text('## 📋 Мои отпуска'));
  if (!rows.length) c.addTextDisplayComponents(text('У вас пока нет заявок на отпуск.'));
  for (const v of open) {
    c.addTextDisplayComponents(text(`**${line(v)}**`));
    c.addActionRowComponents(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`vac:mcx:${v.id}`)
      .setLabel('Отменить отпуск').setEmoji('🚫').setStyle(ButtonStyle.Danger)));
  }
  if (past.length) c.addTextDisplayComponents(text(`**История**\n${past.map((v) => `• ${line(v)}`).join('\n')}`));
  if (note) c.addTextDisplayComponents(text(`-# ${note}`));
  return { components: [c], flags: MessageFlags.IsComponentsV2 };
}
const text = (t) => new TextDisplayBuilder().setContent(t);
const myVacations = (i) => i.reply({ ...myView(i.user.id), flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });

/** Кнопка «Отменить отпуск» под одобренной заявкой (видна в канале заявок) */
const cancelRow = (v) => [new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`vac:cx:${v.id}`).setLabel('Отменить отпуск').setEmoji('🚫').setStyle(ButtonStyle.Secondary))];

/**
 * Сообщение заявки в канале. Для заявок, поданных до того, как бот стал его запоминать, —
 * ищем среди последних сообщений канала заявок по сотруднику и датам.
 */
async function findCard(client, v) {
  try {
    if (v.channel_id && v.message_id) return await (await client.channels.fetch(v.channel_id)).messages.fetch(v.message_id);
    const chId = destinations('requests', 'vacations')[0];
    if (!chId) return null;
    const msgs = await (await client.channels.fetch(chId)).messages.fetch({ limit: 100 });
    const m = msgs.find((x) => x.author.id === client.user.id && x.embeds[0]?.description?.includes(`<@${v.user_id}>`)
      && x.embeds[0].description.includes(range(v)));
    if (m) db.prepare('UPDATE vacations SET channel_id=?, message_id=? WHERE id=?').run(m.channelId, m.id, v.id);
    return m ?? null;
  } catch {
    return null;
  }
}

/** Обновить карточку заявки на всех серверах (старые заявки — одна копия, ищем её в канале) */
async function updateCards(client, v, payload, exceptMessageId = null) {
  if (mirrorsOf('vac', v.id).length) return editAll(client, 'vac', v.id, payload, exceptMessageId);
  const card = await findCard(client, v);
  if (card && card.id !== exceptMessageId) await card.edit(payload).catch(() => {});
}

/** Отменяет отпуск: карточка заявки обновляется, роль «Отпуск» снимается; если отменил не сам сотрудник — ему ЛС */
async function cancelVac(client, v, byId) {
  db.prepare(`UPDATE vacations SET status='cancelled', cancelled_by=?, cancelled_ts=? WHERE id=?`).run(byId, nowTs(), v.id);
  const f = getVac(v.id);
  await updateCards(client, f, { content: '', embeds: [decidedEmbed(f)], components: [] });
  if (byId !== v.user_id) await sendDM(client, v.user_id, { content: `Ваш отпуск ${range(v)} отменён руководством.` });
  syncVacationRole(client).catch(() => {});
  return f;
}

/** Вернуть ошибочно отменённый отпуск: снова «одобрен» тем же руководителем, карточка — с кнопкой «Отменить отпуск» */
export async function restoreVacation(client, id) {
  const v = getVac(id);
  if (!v || v.status !== 'cancelled' || !v.decided_by) return null;
  db.prepare(`UPDATE vacations SET status='approved', cancelled_by=NULL, cancelled_ts=NULL WHERE id=?`).run(id);
  const f = getVac(id);
  await updateCards(client, f, { content: '', embeds: [decidedEmbed(f)], components: cancelRow(f) });
  await syncVacationRole(client).catch(() => {});
  console.log(`Отпуск №${id} восстановлен (был отменён ${v.cancelled_by})`);
  return f;
}

/** Окно перед одобрением: работа сотрудника и переключатель «Переназначать жалобы» */
function workConfirm(v, move) {
  const when = v.start_ts <= nowTs() ? 'сразу после одобрения' : `в день начала отпуска — ${mskDate(v.start_ts)}`;
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(C.warn).setTitle('⚠️ У сотрудника есть работа')
      .setDescription(`**Сотрудник:** <@${v.user_id}>\n**Период:** ${range(v)}` + workBlock(v.user_id) + '\n\n' + (move
        ? `🔁 Жалобы будут переданы другим прокурорам ${when}.`
        : '⏸️ Жалобы останутся за сотрудником на время отпуска. Новые жалобы ему приходить не будут.'))],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`vac:okc:${v.id}:${move ? 1 : 0}`).setLabel('Одобрить').setEmoji('✅').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`vac:tg:${v.id}:${move ? 0 : 1}`).setLabel(`Переназначать жалобы: ${move ? 'да' : 'нет'}`)
        .setEmoji(move ? '🔁' : '⏸️').setStyle(move ? ButtonStyle.Primary : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`vac:okx:${v.id}`).setLabel('Отмена').setStyle(ButtonStyle.Secondary))],
  };
}

/* ---------- кто кого может: по иерархии (/settings → Иерархия, выше — старше) ---------- */
/** Место должности: 1 — ГП, 2 — Первый ЗГП…; без должности — самое низкое */
const placeOf = (rankId) => rankById(rankId)?.sort ?? Infinity;
const placeOfUser = (userId) => placeOf(db.prepare('SELECT rank_id FROM prosecutors WHERE user_id=?').get(userId)?.rank_id);
const placeOfMember = (i) => placeOf(rankOfMember(i.member)?.id ?? db.prepare('SELECT rank_id FROM prosecutors WHERE user_id=?').get(i.user.id)?.rank_id);
const nameOfPlace = (userId) => rankById(db.prepare('SELECT rank_id FROM prosecutors WHERE user_id=?').get(userId)?.rank_id)?.name;

/** Рассмотреть заявку (одобрить / отклонить) — только старше сотрудника по должности; ГП — любую */
function decideDenied(i, v) {
  if (can(i, 'full')) return null;
  if (placeOfMember(i) < placeOfUser(v.user_id)) return null;
  return `⛔ Заявку ${nameOfPlace(v.user_id) ? `${nameOfPlace(v.user_id)} ` : ''}рассматривает руководство выше по должности.`;
}

/**
 * Отменить чужой отпуск: сам одобривший или тот, кто старше и сотрудника, и одобрившего (ГП — любой).
 * Так СГП не отменит отпуск, одобренный ЗГП, и равный по должности не отменит решение коллеги.
 */
function cancelDenied(i, v) {
  if (v.user_id === i.user.id || can(i, 'full')) return null;
  if (!isLeader(i)) return '⛔ Нет прав: отменить отпуск может только сам сотрудник или руководство.';
  const me = placeOfMember(i);
  if (!(me < placeOfUser(v.user_id))) return '⛔ Отменить этот отпуск может только руководство выше сотрудника по должности.';
  if (v.status === 'approved' && v.decided_by && v.decided_by !== i.user.id && !(me < placeOfUser(v.decided_by))) {
    return `⛔ Отпуск одобрил <@${v.decided_by}>${nameOfPlace(v.decided_by) ? ` (${nameOfPlace(v.decided_by)})` : ''} — ` +
      'отменить его может он сам или руководство выше по должности.';
  }
  return null;
}

/* ---------- роутер кнопок и форм ---------- */
export async function handleVac(client, i) {
  const [, action, id, arg] = i.customId.split(':');
  if (action === 'new') return i.showModal(vacationModal());
  if (action === 'subm') return submitVacation(client, i);
  if (action === 'mine') return myVacations(i);
  // cx — кнопка на карточке заявки, mcx — кнопка в «Моих отпусках»
  if (action === 'cx' || action === 'mcx') {
    const v = getVac(Number(id ?? i.values?.[0]));
    if (!v || !['pending', 'approved'].includes(v.status)) {
      return action === 'cx' ? i.update({ components: [] }) : i.update(myView(i.user.id, 'Этот отпуск уже не действует.'));
    }
    // отменить может сам сотрудник, одобривший или руководство выше по должности
    const why = cancelDenied(i, v);
    if (why) return i.reply({ content: why, ...EPH });
    await i.deferUpdate();
    const f = await cancelVac(client, v, i.user.id);
    if (action === 'mcx') return i.editReply(myView(i.user.id, `Отпуск ${range(f)} отменён.`));
    return i.editReply({ content: '', embeds: [decidedEmbed(f)], components: [] });
  }

  if (!isLeader(i)) return i.reply({ content: '⛔ Решение принимает руководство.', ...EPH });
  const v = getVac(Number(id));
  if (!v || v.status !== 'pending') return i.update({ components: [] });
  // свою заявку одобряет или отклоняет другой руководитель (кроме ГП — над ним никого нет)
  if (v.user_id === i.user.id && !can(i, 'full')) return i.reply({ content: '⛔ Свою заявку нельзя рассмотреть самому.', ...EPH });
  const why = decideDenied(i, v);
  if (why) return i.reply({ content: why, ...EPH });

  // у сотрудника есть работа — сначала окно с ней и переключатель «Переназначать жалобы» (по умолчанию — да)
  if ((action === 'ok' && workLines(v.user_id).length) || action === 'tg') {
    const move = action === 'ok' || arg === '1';
    const view = workConfirm(v, move);
    return action === 'tg' ? i.update(view) : i.reply({ ...view, ...EPH });
  }
  if (action === 'okx') return i.update({ content: 'Заявка пока не рассмотрена.', embeds: [], components: [] });
  // ok — кнопка на карточке (работы нет), okc — «Одобрить» в окне с работой сотрудника
  if (action === 'ok' || action === 'okc') {
    const onCard = action === 'ok';
    if (onCard) {
      db.prepare(`UPDATE vacations SET status='approved', decided_by=?, decided_ts=?, channel_id=?, message_id=? WHERE id=?`)
        .run(i.user.id, nowTs(), i.message.channelId, i.message.id, v.id);
    } else {
      // «Переназначать: нет» — жалобы остаются за сотрудником на время отпуска (новые ему всё равно не придут)
      db.prepare(`UPDATE vacations SET status='approved', decided_by=?, decided_ts=?, keep_work=? WHERE id=?`)
        .run(i.user.id, nowTs(), arg === '0' ? 1 : 0, v.id);
    }
    const done = { content: '', embeds: [decidedEmbed(getVac(v.id))], components: cancelRow(v) };
    await i.update(onCard ? done : { content: `✅ Отпуск <@${v.user_id}> одобрен.`, embeds: [], components: [] });
    await updateCards(client, getVac(v.id), done, onCard ? i.message.id : null);
    await sendDM(client, v.user_id, { content: `Ваш отпуск ${range(v)} одобрен ✅` });
    syncVacationRole(client).catch(() => {});
    return;
  }
  if (action === 'no') {
    return i.showModal(new ModalBuilder().setCustomId(`vac:nm:${v.id}`).setTitle('Причина отказа').addComponents(
      input('reason', 'Причина отказа', 'Укажите причину отказа...', TextInputStyle.Paragraph, true)));
  }
  if (action === 'nm') {
    const reason = i.fields.getTextInputValue('reason').trim();
    db.prepare(`UPDATE vacations SET status='rejected', decided_by=?, decided_ts=?, reject_reason=? WHERE id=?`)
      .run(i.user.id, nowTs(), reason, v.id);
    const payload = { content: '', embeds: [decidedEmbed(getVac(v.id))], components: [] };
    await (i.isFromMessage() ? i.update(payload) : i.reply({ ...payload, ...EPH }));
    await updateCards(client, getVac(v.id), payload, i.message?.id);
    await sendDM(client, v.user_id, { content: `Ваша заявка на отпуск ${range(v)} отклонена ❌\nПричина: ${reason}` });
    return;
  }
}

/* ---------- /vacations, /cancel_vacation ---------- */
export async function vacations(client, i) {
  const n = nowTs();
  const rows = db.prepare(`SELECT * FROM vacations WHERE status='approved' AND end_ts>=? ORDER BY start_ts`).all(n);
  // ID — номер заявки на отпуск (тот же номер — в «Истории отпусков» кабинета)
  const text = fitLines(rows.map((r) => `${r.start_ts <= n ? '🏖️' : '✅'} **ID: ${r.id}** — <@${r.user_id}>\n└ ${range(r)}`));
  return i.reply({
    embeds: [new EmbedBuilder().setColor(COLOR).setTitle('🏖️ Отпуска')
      .setDescription(text || 'Активных отпусков нет.').setFooter({ text: stamp() })],
    ...EPH,
  });
}

export async function cancelVacation(client, i) {
  const u = i.options.getUser('user');
  const list = db.prepare(`SELECT * FROM vacations WHERE user_id=? AND status IN ('approved','pending') AND end_ts>=?`).all(u.id, nowTs());
  if (!list.length) return i.reply({ content: 'У сотрудника нет активных отпусков.', ...EPH });
  const denied = list.map((v) => cancelDenied(i, v)).filter(Boolean);
  const allowed = list.filter((v) => !cancelDenied(i, v));
  if (!allowed.length) return i.reply({ content: denied[0], ...EPH });
  await i.deferReply(EPH);
  for (const v of allowed) await cancelVac(client, v, i.user.id);
  return i.editReply(`Отпуск сотрудника <@${u.id}> отменён (записей: ${allowed.length}).` +
    (denied.length ? `\nНе отменено (${denied.length}): ${denied[0]}` : ''));
}

/* ---------- роль «Отпуск»: выдаётся в день начала, снимается по окончании ---------- */
// кому роль «Отпуск» выдал сам бот (по одобренному отпуску): её он и снимает, когда отпуска больше нет —
// даже если бот был выключен в день окончания. Выданную вручную не трогает.
db.exec('CREATE TABLE IF NOT EXISTS vacation_role_given (user_id TEXT PRIMARY KEY)');
let membersLoaded = false;
export async function syncVacationRole(client) {
  if (!conf.automation()) return; // автоматика выключена в /settings — роль бот сам не выдаёт и не снимает
  const roleId = conf.vacationRoleId(); // /settings или .env
  // без Server Members Intent список участников не получить (запрос завис бы на ~2 минуты)
  if (!roleId || !client.options.intents.has(GatewayIntentBits.GuildMembers)) return;
  const guild = client.guilds.cache.find((g) => g.roles.cache.has(roleId)); // сервер, где живёт роль «Отпуск»
  const role = guild?.roles.cache.get(roleId);
  if (!role) return;
  if (!membersLoaded) { await fetchMembers(guild); membersLoaded = true; }
  const n = nowTs();
  const active = new Set(db.prepare(`SELECT DISTINCT user_id FROM vacations WHERE status='approved' AND start_ts<=? AND end_ts>=?`)
    .all(n, n).map((r) => r.user_id));
  const given = db.prepare('INSERT OR IGNORE INTO vacation_role_given(user_id) VALUES(?)');
  for (const uid of active) {
    const m = guild.members.cache.get(uid);
    if (!m) continue;
    // роль на время отпуска через бота — под управлением бота (снимет по окончании), даже если её успели выдать вручную
    if (!m.roles.cache.has(roleId)) { if (await m.roles.add(roleId, 'Начался отпуск').then(() => true, () => false)) given.run(uid); } else given.run(uid);
  }
  // снимаем у тех, кому её выдал бот, а отпуска через бота сейчас нет (закончился, отменён) — когда бы это ни было.
  // Плюс по-старому: отпуск через бота закончился или отменён за последние 2 дня (роль выдана до появления этой отметки)
  const mine = new Set(db.prepare('SELECT user_id FROM vacation_role_given').all().map((r) => r.user_id));
  const known = new Set(db.prepare(`SELECT DISTINCT user_id FROM vacations WHERE (status='approved' AND end_ts BETWEEN ? AND ?)
                                    OR (status='cancelled' AND cancelled_ts>=?)`).all(n - 2 * 86400, n, n - 2 * 86400).map((r) => r.user_id));
  for (const m of role.members.values()) {
    if ((mine.has(m.id) || known.has(m.id)) && !active.has(m.id)) await m.roles.remove(roleId, 'Отпуск закончился').catch(() => {});
  }
  for (const uid of mine) if (!active.has(uid)) db.prepare('DELETE FROM vacation_role_given WHERE user_id=?').run(uid);
}

// жалобы переданы при начале отпуска — в карточке одобренного отпуска строка «Жалобы переданы…»
setHandoverHook(async (client, id) => {
  const v = getVac(id);
  if (v?.status === 'approved') await updateCards(client, v, { content: '', embeds: [decidedEmbed(v)], components: cancelRow(v) });
});

/**
 * «Текущая работа» на заявках, которые ждут решения, — всегда как сейчас: бот сам закрывает, передаёт и назначает
 * жалобы и кураторство и в этот момент правит карточку (src/events.js). Правится только изменившаяся карточка.
 * Без userIds — все ждущие заявки (один раз при запуске).
 */
const shownWork = new Map();
export async function refreshPendingWork(client, userIds = null) {
  for (const v of db.prepare(`SELECT * FROM vacations WHERE status='pending'`).all()) {
    if (userIds && !userIds.includes(v.user_id)) continue;
    const block = workBlock(v.user_id);
    if (shownWork.get(v.id) === block) continue;
    shownWork.set(v.id, block);
    await updateCards(client, v, { embeds: [requestEmbed(v)] });
  }
}
onWorkChange(refreshPendingWork);
