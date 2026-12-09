import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, LabelBuilder, ModalBuilder, StringSelectMenuBuilder,
  TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { db, getSetting, setSetting } from './db.js';
import { applicantFromTitle, fetchComplaintDetails, fetchFirstPost, fetchPage, fetchThreads, numberOf, uniqueThreads } from './forum.js';
import { analyzeText, docWarnings, mayUseAI, resultEmbed } from './analyze.js';
import { can, isLeader, isSenior, rankAnywhere } from './access.js';
import { accusedIds } from './restricted.js';
import { workChanged } from './events.js';
import { rankById, ranks, ranksInText, reviewersOf } from './hierarchy.js';
import { conf } from './config.js';
import { PETITION_COLOR, docName, isPetition, petitionOf, petitionSubject, words } from './doc.js';
import { closedText, extendedText, isAlertMessage, resolveAlerts } from './alerts.js';
import { deleteAll, destinations, editAll, messageUrl, mirrorByMessage, mirrorsOf, sendAll } from './mirror.js';
import { groundsEmbed, groundsOf, queueGrounds, recheckForm, repeatDependents } from './grounds.js';
import { C, COLOR, EPH, displayNameOf, listProsecutors, msk, nameAndTag, nowTs, safeText, sendDM, stamp } from './util.js';

/** Дедлайн ответа (нажать «Принять») — через столько часов после подачи жалобы: время первого напоминания (по умолчанию 24) */
export const respondHours = () => conf.reminderHours()[0] ?? 24;
/** Срок ответа: от подачи жалобы на форуме; если назначили уже позже — минимум N часов на то, чтобы принять (/settings → Жалобы) */
export const respondByOf = (c, now = nowTs()) => Math.max((c.created_ts ?? now) + respondHours() * 3600, now + conf.minRespondHours() * 3600);
const PAGE = 25;
const YELLOW = C.warn;
const RESULTS = { satisfied: 'удовлетворена', rejected: 'отклонена' };

export const getComplaint = (id) => db.prepare('SELECT * FROM complaints WHERE thread_id=?').get(id);
// форум не открылся при публикации: «Сведений о нарушителе» нет — неизвестно, на кого жалоба (src/deadlines.js — autoAssign)
try { db.exec('ALTER TABLE complaints ADD COLUMN details_failed INTEGER NOT NULL DEFAULT 0'); } catch { /* уже есть */ }
/** Сколько ждать сведений с форума, прежде чем назначить жалобу без них */
const DETAILS_WAIT_SEC = 30 * 60;
// ходатайство (src/doc.js): kind='petition', subject — о чём оно
for (const col of ['kind TEXT', 'subject TEXT', 'addressed_to TEXT']) { try { db.exec(`ALTER TABLE complaints ADD COLUMN ${col}`); } catch { /* уже есть */ } }
/**
 * Прокурор, которому адресовано ходатайство: имя и фамилия из шапки («Прокурору Marco Royce») — по нику в базе.
 * Несколько подошло или никто — null (назначается как обычно).
 */
const addresseeIdOf = (line) => {
  if (!line) return null;
  const ids = accusedIds(line); // имя и фамилия из ника — целыми словами, как при поиске обвиняемого
  return ids.length === 1 ? ids[0] : null;
};

/* ---------- embed'ы ---------- */
// Заголовок и автор приходят с публичного форума: экранируем разметку, чтобы в карточку
// нельзя было подсунуть свою ссылку вида [текст](адрес) или сломать оформление
/** Заявитель — имя из текста жалобы (пункт 1), а не аккаунт форума: они часто различаются */
/** Заявитель — из названия темы («…№593 ОТ ГР-А John Rosenwald»); если в названии его нет — из текста, затем аккаунт форума */
const applicantOf = (c) => applicantFromTitle(c.title) || c.applicant || c.author || '—';
// ходатайство: номер — если есть, «О чём: об ознакомлении…» вместо названия темы
const head = (c) => (isPetition(c)
  ? `${c.number ? `**Номер:** №${c.number}\n` : ''}**О чём:** ${safeText(c.subject || c.title || '')}\n` +
    (c.addressed_to ? `**Кому:** ${safeText(displayNameOf(c.addressed_to) ?? '')}`.replace(/:\*\* $/, `:** <@${c.addressed_to}>`) + '\n' : '')
  : `**Номер:** №${c.number ?? '?'}\n**Тема:** ${safeText(c.title ?? '')}\n`) +
  `**Заявитель:** ${safeText(applicantOf(c))}\n**Ссылка:** [Открыть на форуме](${c.url})`;

/** Пометка дубликата в карточке — строкой в конце, как в оригинале */
const DUP_LINE = '\n\n⚠️ **Дубликат номера жалобы!**';

/**
 * Дубликат номера: такой номер уже есть у другой жалобы. Не дубликат — повторная подача на рассмотрение:
 * тот же заявитель с тем же номером, а прежняя жалоба уже закрыта.
 */
export function isDuplicate(number, threadId, applicant) {
  if (!number) return false;
  const same = (a) => !!a && !!applicant && a.toLowerCase().replace(/\s+/g, ' ').trim() === applicant.toLowerCase().replace(/\s+/g, ' ').trim();
  return db.prepare('SELECT status, applicant FROM complaints WHERE number=? AND thread_id!=?').all(number, threadId)
    .some((r) => !(['closed', 'old'].includes(r.status) && same(r.applicant)));
}

/** Отдельное предупреждение в канал сразу после карточки дубликата */
export function duplicateEmbed(c) {
  const first = db.prepare('SELECT url FROM complaints WHERE number=? AND thread_id!=? ORDER BY created_ts LIMIT 1').get(c.number, c.thread_id);
  return new EmbedBuilder().setColor(C.danger).setTitle('⚠️ Дубликат номера жалобы!')
    .setDescription(`**Внимание:** Жалоба с номером **№${c.number ?? '?'}** уже была подана ранее!\n\n` +
      `Возможно, заявитель ошибся в нумерации.\nПроверьте форум: [Открыть тему](${first?.url ?? c.url})`)
    .setFooter({ text: stamp(c.created_ts) });
}

/* ---------- иерархия: кто рассматривает жалобу (/settings → Иерархия) ---------- */
/** id должностей, которые рассматривают жалобу; null — жалоба не на сотрудника ОГП, её может вести любой прокурор */
const reviewerRanks = (c) => {
  if (!c?.target_rank || !rankById(c.target_rank)) return null;
  const r = reviewersOf(c.target_rank);
  // на эту должность никто не назначен рассматривать (например, на ГП) — рассматривает высшая должность
  return r.length ? r : [ranks()[0]?.id].filter(Boolean);
};
const fitsRank = (c, rankId) => { const r = reviewerRanks(c); return !r || r.includes(rankId); };
const reviewerNames = (c) => (reviewerRanks(c) ?? []).map((id) => rankById(id)?.name).filter(Boolean);
/** Кому выключено распределение жалоб (/distribution) */
export const assignOff = () => new Set(db.prepare('SELECT user_id FROM assign_off').all().map((r) => r.user_id));
/** «на кого»: ЗГП → ЗГП, Прокурор → прокурора, Первый ЗГП → первого ЗГП, Помощник прокурора → помощника прокурора */
const whom = (name) => name.split(' ').map((w) => {
  if (/^[А-ЯЁA-Z]{2,}$/.test(w)) return w; // сокращение
  const low = w.toLowerCase();
  if (/ый$|ой$/.test(low)) return low.replace(/(ый|ой)$/, 'ого');
  if (/ий$/.test(low)) return low.replace(/ий$/, /[гкх]ий$/.test(low) ? 'ого' : 'его');
  if (/ь$/.test(low)) return low.replace(/ь$/, 'я');
  return /[бвгджзклмнпрстфхцчшщ]$/.test(low) ? `${low}а` : low;
}).join(' ');
/** «🔒 Жалоба на ЗГП» */
function targetLine(c) {
  const t = c?.target_rank && !isPetition(c) ? rankById(c.target_rank) : null;
  return t ? `\n\n🔒 **Жалоба на ${whom(t.name)}**` : '';
}
/**
 * Должность нарушителя: сотрудник ОГП, которого назвали в жалобе по нику (его должность из базы),
 * иначе должность из текста «Сведения о нарушителе» («ЗГП Иванов», «прокурор Travis Coils»).
 */
export function targetRankOf(violator) {
  if (!violator) return null;
  const named = accusedIds(violator).map((id) => rankById(db.prepare('SELECT rank_id FROM prosecutors WHERE user_id=?').get(id)?.rank_id));
  // «Офис Генерального прокурора Markus Wise», «сотрудник ОГП» — это ведомство, а не должность «ГП»
  const text = violator.replace(/офис\S*\s+генеральн\S*\s+прокурор\S*(\s+штата(\s+[А-ЯЁA-Z][\w-]*){1,2})?/gi, ' ');
  // нарушителей несколько — рассматривает тот, кто может рассматривать самого старшего из них
  const all = [...named, ...ranksInText(text)].filter(Boolean).sort((x, y) => x.sort - y.sort);
  return all[0]?.id ?? null;
}

/** Закрытая жалоба — как в оригинале: «🟢 Жалоба №… — Удовлетворена», тема, заявитель, ссылки, время закрытия */
const CLOSED = {
  satisfied: ['🟢', 'Удовлетворена', C.success],
  rejected: ['🔴', 'Отклонена', C.danger],
};
function closedEmbed(c) {
  const w = words(c);
  const [dot, , color] = CLOSED[c.result] ?? ['⚪', 'Закрыта', C.muted];
  const word = c.result ? w[c.result] : w.closedWord;
  const lines = [
    `**${w.about}:** ${safeText((isPetition(c) && c.subject) || c.title || '')}`,
    `**Заявитель:** ${safeText(applicantOf(c))}`,
    `**Ссылка:** [Форум](${c.url})`,
    ...(c.close_url ? [`**Ответ:** [Открыть](${c.close_url})`] : []),
    '',
    `**${w.closedWord}:** ${msk(c.closed_ts ?? nowTs())}`,
  ];
  return new EmbedBuilder().setColor(color).setTitle(`${dot} ${docName(c)} — ${word}`)
    .setDescription(lines.join('\n')).setFooter({ text: stamp(c.closed_ts ?? nowTs()) });
}

export function complaintEmbed(c) {
  const e = new EmbedBuilder().setDescription(head(c) + targetLine(c) + (c.duplicate ? DUP_LINE : ''));
  if (c.status === 'closed') return closedEmbed(c);
  const pet = isPetition(c); // ходатайство — бирюзовая полоска и своё название
  if (!c.assignee_id) {
    e.setColor(pet ? PETITION_COLOR : C.brand).setTitle(`${pet ? '📨' : '🔔'} ${docName(c)}`).setFooter({ text: stamp(c.created_ts) });
    return e;
  }
  const accepted = c.status === 'accepted';
  e.setColor(pet ? PETITION_COLOR : YELLOW).setTitle(`${accepted ? '🟡' : pet ? '📨' : '📋'} ${docName(c)}`)
    .setFooter({ text: stamp(accepted ? c.accepted_ts : c.assigned_ts) });
  e.addFields(
    { name: 'Назначено', value: displayNameOf(c.assignee_id) ? safeText(displayNameOf(c.assignee_id)) : `<@${c.assignee_id}>`, inline: true },
    { name: 'Дедлайн', value: msk(c.close_by), inline: true }); // 72 ч с момента подачи жалобы на форуме
  return e;
}

const STATUS_TEXT = { new: 'Новая', assigned: 'Назначена', accepted: 'В работе', closed: 'Закрыта', old: 'Архив' };

/** Статус в «Инфо» — значок по состоянию, как в оригинале («🟡 В работе») */
const STATUS_ICON = { new: '🔔', assigned: '📋', accepted: '🟡', old: '📦' };
const statusLine = (c) => (c.status === 'closed'
  ? `${{ satisfied: '🟢', rejected: '🔴' }[c.result] ?? '⚪'} ${words(c).closedWord}${c.result ? ` (${words(c)[c.result].toLowerCase()})` : ''}`
  : `${STATUS_ICON[c.status] ?? '•'} ${STATUS_TEXT[c.status] ?? c.status}`);

/** «Инфо» — один в один с оригиналом: по три поля в ряд, дедлайны ответа и закрытия рядом */
export function infoEmbed(c) {
  const who = nameAndTag(c.assignee_id); // «Gora💢 (@Gora💢)»
  const e = new EmbedBuilder().setColor(C.details).setTitle(`ℹ️ ${docName(c)}`)
    .setDescription(`**${safeText(c.title ?? '')}**` + (isPetition(c) && c.subject ? `\nО чём: ${safeText(c.subject)}` : ''))
    .addFields(
      { name: 'Заявитель', value: safeText(applicantOf(c)), inline: true },
      { name: 'Статус', value: statusLine(c), inline: true },
      { name: 'Исполнитель', value: who, inline: true },
      { name: 'Создана', value: msk(c.created_ts), inline: true },
      { name: 'Назначена', value: c.assigned_ts ? msk(c.assigned_ts) : '—', inline: true },
      { name: 'Ответ на форуме', value: c.replies > 0 ? '✅ Да' : '❌ Нет', inline: true },
      { name: 'Дедлайн ответа', value: c.respond_by && c.status !== 'new' ? msk(c.respond_by) : '—', inline: true },
      { name: 'Дедлайн закрытия', value: c.close_by ? msk(c.close_by) : '—', inline: true },
      { name: 'Закрыта', value: c.closed_ts ? msk(c.closed_ts) : '—', inline: true },
      { name: 'Ссылка', value: `[Открыть на форуме](${c.url})` + (c.close_url ? `\n[Ответ прокурора](${c.close_url})` : '') });
  if (c.duplicate) e.addFields({ name: 'Дубликат', value: '⚠️ Номер совпадает с другой жалобой' });
  if (targetLine(c)) e.addFields({ name: 'Ограничение', value: targetLine(c).trim().replace(/\*\*/g, '').replace(/^🔒 /, '') });
  return e.setFooter({ text: stamp() });
}

/* ---------- компоненты ---------- */
/**
 * Кого можно назначить на жалобу c: по иерархии (жалобу на ЗГП — Первый ЗГП и ГП и т.д.), никогда — обвиняемого
 * и тех, кому распределение выключено (/distribution off)
 */
// отпускники в список не попадают: на время отпуска их жалобы передаются другим (src/workload.js)
const candidatesOf = (c) => listProsecutors({ exclude: [...accusedIds(c?.violator), ...offFor(c)] })
  .filter((p) => p.takes && !p.vacation && fitsRank(c, p.rank_id));
/**
 * Кому из «распределение выключено» эту жалобу всё же можно дать: если её больше некому рассматривать
 * (жалоба на Первого ЗГП — только ГП, а ГП выключил себе распределение), выключение не действует.
 */
function offFor(c) {
  const off = assignOff();
  if (!off.size) return off;
  const accused = new Set(accusedIds(c?.violator));
  const others = listProsecutors().some((p) => p.takes && !off.has(p.user_id) && !accused.has(p.user_id) && fitsRank(c, p.rank_id));
  return others ? off : new Set();
}

/** Сколько жалоб сейчас в работе у каждого прокурора — показывается в списке выбора */
const workload = () => new Map(db.prepare(`SELECT assignee_id id, COUNT(*) n FROM complaints
  WHERE status IN ('assigned','accepted') GROUP BY assignee_id`).all().map((r) => [r.id, r.n]));

/** withAuto — первым пунктом «Автоматически» (только на 1-й странице; ради него страницы на 24 человека) */
function pickerRows(tid, page, selId, pgId, extra = [], c = null, withAuto = false) {
  const list = candidatesOf(c ?? getComplaint(tid));
  const load = workload();
  const size = withAuto ? PAGE - 1 : PAGE;
  const pages = Math.max(1, Math.ceil(list.length / size));
  page = Math.min(Math.max(page, 0), pages - 1);
  const slice = list.slice(page * size, (page + 1) * size);
  const auto = withAuto && page === 0
    ? [{ label: 'Автоматически', value: 'auto', description: 'Бот сам выберет наименее загруженного прокурора' }] : [];
  const rows = [];
  if (slice.length || auto.length) {
    rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId(`${selId}:${tid}:${page}`)
        .setPlaceholder(`Прокуроры (стр. ${page + 1}/${pages})`)
        .addOptions(...auto, ...slice.map((p) => ({
          label: (p.vacation ? '[Отпуск] ' : '') + p.name.slice(0, 90), value: p.user_id,
          // должность по ролям (СГП, ЗГП, Прокурор…), как в оригинале — под именем
          description: `${p.position ?? (p.senior ? 'Старший состав' : 'Прокурор')} • в работе: ${load.get(p.user_id) ?? 0}`,
        })))));
  }
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${pgId}:${tid}:${page - 1}`).setLabel('◀ Назад')
      .setStyle(ButtonStyle.Secondary).setDisabled(page <= 0),
    new ButtonBuilder().setCustomId(`${pgId}:${tid}:${page + 1}`).setLabel('Вперёд ▶')
      .setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1),
    ...extra));
  return rows;
}

// как в оригинале: список, под ним «Назад / Вперёд / Авто», и ниже отдельной строкой «Обновить список»
const unassignedRows = (c, page = 0) => [
  ...pickerRows(c.thread_id, page, 'c:sel', 'c:pg', [
    new ButtonBuilder().setCustomId(`c:auto:${c.thread_id}`).setLabel('🎲 Авто').setStyle(ButtonStyle.Primary),
  ], c),
  new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`c:ref:${c.thread_id}:${page}`).setLabel('🔄 Обновить список').setStyle(ButtonStyle.Secondary)),
];

function actionRows(c) {
  const accepted = c.status === 'accepted';
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`c:acc:${c.thread_id}`).setLabel(accepted ? 'В работе' : 'Принять')
      .setEmoji('✅').setStyle(accepted ? ButtonStyle.Secondary : ButtonStyle.Success).setDisabled(accepted),
    new ButtonBuilder().setCustomId(`c:re:${c.thread_id}`).setLabel('Переназначить').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`c:cl:${c.thread_id}`).setLabel('Закрыть').setEmoji('📝').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`c:inf:${c.thread_id}`).setLabel('Инфо').setEmoji('ℹ️').setStyle(ButtonStyle.Secondary))];
}

/** Полное содержимое сообщения жалобы в канале для её текущего состояния. */
export function messagePayload(c, page = 0) {
  const embeds = [complaintEmbed(c)];
  // возможные основания для отказа (ст. 6 Регламента) — в том же сообщении, вторым блоком, пока жалоба открыта
  const g = c.status !== 'closed' && groundsOf(c.thread_id);
  if (g) embeds.push(groundsEmbed(c, g.found, g.ai));
  if (c.status === 'closed') return { content: '', embeds, components: [] };
  if (!c.assignee_id) return { content: '', embeds, components: unassignedRows(c, page) };
  // упоминание исполнителя остаётся и после «Принять» — убирается только с закрытием (удовлетворена / отклонена)
  return { content: `<@${c.assignee_id}>, вам ${words(c).assigned} ${words(c).nom}.`, embeds, components: actionRows(c) };
}

/* ---------- назначение ---------- */
/** Дедлайн закрытия: 72 ч с момента подачи жалобы на форуме */
const deadlineOf = (c) => (c.created_ts ?? nowTs()) + conf.deadlineHours() * 3600;

/** Назначить жалобу (сбрасывает принятие и просрочки). ЛС исполнителю уходит в фоне. */
export function assign(client, c, userId, auto = false) {
  const now = nowTs();
  db.prepare(`UPDATE complaints SET assignee_id=?, status='assigned', assigned_ts=?, accepted_ts=NULL,
              respond_by=?, close_by=?, notified_respond=0, notified_close=0, remind_stage=0, last_nag_ts=NULL
              WHERE thread_id=?`)
    // срок считается от подачи жалобы на форуме, а не от назначения; при переназначении не сбрасывается
    .run(userId, now, respondByOf(c, now), c.close_by ?? deadlineOf(c), c.thread_id);
  const f = getComplaint(c.thread_id);
  workChanged(client, c.assignee_id, userId); // у прежнего и нового исполнителя поменялась «Текущая работа»
  // прежнему исполнителю — его ЛС «Вам назначена жалоба» меняется на «🔄 Жалоба переназначена»;
  // если то ЛС бот не знает (отправлено до обновления или удалено) — пишет новое
  if (c.assignee_id && c.assignee_id !== userId) {
    const payload = { embeds: [new EmbedBuilder().setColor(C.muted).setTitle(`🔄 ${words(c).Nom} ${words(c).reassigned}`)
      .setDescription(`${head(c)}\n\n**Новый исполнитель:** ${nameAndTag(userId)}`).setFooter({ text: stamp(now) })] };
    (async () => {
      const ch = c.dm_message_id ? await client.channels.fetch(c.dm_channel_id).catch(() => null) : null;
      const msg = ch ? await ch.messages.fetch(c.dm_message_id).catch(() => null) : null;
      if (!msg || !(await msg.edit(payload).then(() => true, () => false))) await sendDM(client, c.assignee_id, payload);
    })().catch((e) => console.error(`ЛС «переназначена» по жалобе №${c.number}: ${e.message}`));
  }
  const dm = sendDM(client, userId, {
    embeds: [
      new EmbedBuilder().setColor(COLOR)
        .setTitle(`${isPetition(f) ? '📨' : '📋'} Вам ${auto ? 'автоматически ' : ''}${words(f).assigned} ${words(f).nom}`)
        .setDescription(`${head(f)}\n\n**Дедлайн ответа:** ${msk(f.respond_by)}\n**Дедлайн закрытия:** ${msk(f.close_by)}`)
        .setFooter({ text: stamp(now) }),
    ],
  }).then((m) => {
    if (m) db.prepare('UPDATE complaints SET dm_channel_id=?, dm_message_id=? WHERE thread_id=? AND assignee_id=?').run(m.channelId, m.id, c.thread_id, userId);
    return m;
  });
  dmSent.set(c.thread_id, dm);
  return f;
}

/**
 * «📋 Вам назначена жалоба» в ЛС — ссылкой на карточку жалобы на сервере. Вызывается, когда карточка уже на месте
 * (опубликована или переопубликована после переназначения): при назначении её ещё может не быть.
 */
const dmSent = new Map(); // жалоба → отправка ЛС последнему исполнителю
export async function linkAssignDM(client, tid) {
  const pending = dmSent.get(tid);
  if (!pending) return;
  dmSent.delete(tid);
  const m = await pending.catch(() => null);
  const c = getComplaint(tid);
  const legacy = !mirrorsOf('complaint', tid).length && c?.message_id && complaintChannels()[0];
  const url = messageUrl(client, 'complaint', tid)
    ?? (legacy ? `https://discord.com/channels/${client.channels.cache.get(legacy)?.guildId}/${legacy}/${c.message_id}` : null);
  if (!m?.embeds?.[0] || !url || url.includes('/undefined/')) return;
  // герб — вложение сообщения: embed должен ссылаться на него как attachment://, иначе после правки
  // Discord показывает вложение отдельной картинкой над карточкой
  await m.edit({ embeds: [EmbedBuilder.from(m.embeds[0]).setURL(url).setThumbnail('attachment://logo.webp')] })
    .catch((e) => console.error(`ссылка в ЛС по жалобе №${c?.number}: ${e.message}`));
}

/** Наименее загруженный подходящий прокурор (не в отпуске, не обвиняемый, для жалоб на руководство — старший состав) */
export function pickAuto(c = null, exclude = []) {
  const n = nowTs();
  const skip = new Set([...accusedIds(c?.violator), ...exclude, ...offFor(c)]);
  const rows = db.prepare(`
    SELECT p.user_id, p.senior, p.rank_id FROM prosecutors p
    WHERE p.takes=1 -- право «Прокурор» или старший состав (должность из иерархии сама жалоб не даёт)
      AND p.on_leave=0 -- роль «Отпуск», выданная вручную, тоже считается отпуском
      AND NOT EXISTS (SELECT 1 FROM vacations v WHERE v.user_id=p.user_id AND v.status='approved'
                      AND v.start_ts<=? AND v.end_ts>=?)
    -- старший состав — в последнюю очередь: сначала прокуроры, и только если подходящих нет — СС
    ORDER BY p.senior,
             (SELECT COUNT(*) FROM complaints c WHERE c.assignee_id=p.user_id AND c.status IN ('assigned','accepted')),
             RANDOM()`).all(n, n);
  const fit = rows.filter((p) => !skip.has(p.user_id) && fitsRank(c, p.rank_id));
  // ходатайство адресовано конкретному прокурору («Прокурору Marco Royce») — ему, если он может его взять
  // (не в отпуске, распределение не выключено, есть право «Прокурор»); иначе — как обычно
  if (c?.addressed_to && fit.some((p) => p.user_id === c.addressed_to)) return c.addressed_to;
  // высшая должность (ГП) автоматически получает жалобу, только если больше её рассматривать некому
  // (жалоба на Первого ЗГП); вручную на ГП назначить можно любую
  const top = ranks()[0]?.id;
  return (fit.find((p) => p.rank_id !== top) ?? fit[0])?.user_id;
}

/** null — можно назначать; иначе причина отказа */
function ineligible(c, userId) {
  if (accusedIds(c.violator).includes(userId)) return 'Нельзя назначить жалобу на самого обвиняемого.';
  if (offFor(c).has(userId)) return '⛔ Этому сотруднику распределение жалоб выключено.';
  if (listProsecutors().find((p) => p.user_id === userId)?.vacation) {
    return '⛔ Сотрудник в отпуске: на время отпуска его жалобы передаются другим прокурорам.';
  }
  if (!db.prepare('SELECT takes FROM prosecutors WHERE user_id=?').get(userId)?.takes) {
    return '⛔ Этот сотрудник не получает жалобы: у его роли нет права «Прокурор» (/settings → Доступ).';
  }
  if (!fitsRank(c, db.prepare('SELECT rank_id FROM prosecutors WHERE user_id=?').get(userId)?.rank_id)) {
    return `⛔ Эту жалобу рассматривают: ${reviewerNames(c).join(', ') || '—'}.`;
  }
  return null;
}

/** Каналы «Жалобы» на всех серверах бота */
const complaintChannels = () => destinations('complaints');

/**
 * Обновить карточку жалобы во всех каналах (автоназначение, закрытие на форуме, продление).
 * exceptMessageId — копия, которую уже обновило нажатие кнопки.
 */
export async function refreshMessage(client, c, exceptMessageId = null) {
  if (!c) return;
  const open = ['new', 'assigned', 'accepted'].includes(c.status);
  if (mirrorsOf('complaint', c.thread_id).length) {
    await editAll(client, 'complaint', c.thread_id, messagePayload(c), exceptMessageId);
    // карточку открытой жалобы удалили из канала вручную — публикуем заново, иначе жалоба «пропадает»
    if (open && !mirrorsOf('complaint', c.thread_id).length) await repostLost(client, c);
    return;
  }
  // карточки, опубликованные до синхронизации серверов, — одна копия в первом канале
  const chId = complaintChannels()[0];
  if (!chId || c.message_id === exceptMessageId) return;
  if (!c.message_id) { if (open) await repostLost(client, c); return; }
  try {
    const ch = await client.channels.fetch(chId);
    await ch.messages.edit(c.message_id, messagePayload(c));
  } catch (e) {
    if (e?.code === 10008 && open) await repostLost(client, c); // сообщение удалено
  }
}
async function repostLost(client, c) {
  if (!complaintChannels().length) return;
  console.warn(`Карточка жалобы №${c.number} была удалена из канала — публикую заново`);
  await repostCard(client, c);
}

/* ---------- переназначение: старая карточка удаляется, новая — отдельным сообщением ---------- */
/** Карточка жалобы в канале (копия на любом сервере), а не личный список выбора */
const isComplaintCard = (messageId, c) => !!messageId && (messageId === c.message_id
  || mirrorsOf('complaint', c.thread_id).some((m) => m.message_id === messageId));
/** Новая карточка жалобы во все каналы «Жалобы»; дальше бот правит уже её */
async function repostCard(client, f) {
  // «Дубликат номера» стоит под карточкой — переезжает вместе с ней, на старом месте не остаётся
  if (f.duplicate) await deleteAll(client, 'dup', f.thread_id);
  const sent = await sendAll(client, complaintChannels(), messagePayload(f), { kind: 'complaint', ref: f.thread_id });
  if (sent[0]) db.prepare('UPDATE complaints SET message_id=? WHERE thread_id=?').run(sent[0].id, f.thread_id);
  if (f.duplicate && sent.length) {
    await sendAll(client, sent.map((m) => m.channelId), { embeds: [duplicateEmbed(f)] }, { kind: 'dup', ref: f.thread_id });
  }
  await linkAssignDM(client, f.thread_id);
}
/** Переназначить: новому исполнителю ЛС, прежнему — «переназначена», старая карточка удаляется, новая — в канал */
export async function reassign(client, c, target, auto = false) {
  const f = assign(client, c, target, auto);
  await deleteAll(client, 'complaint', c.thread_id);
  if (c.message_id) { // карточка, отправленная до синхронизации серверов
    const ch = await client.channels.fetch(complaintChannels()[0]).catch(() => null);
    await ch?.messages.delete(c.message_id).catch(() => {});
  }
  await repostCard(client, f);
  return f;
}

/* ---------- обработчики ---------- */
const canAct = (i, c) => i.user.id === c.assignee_id || isLeader(i);
/** Назначать жалобы: роли с правом «Распределение жалоб» и руководство */
const canAssign = (i) => can(i, 'assign') || isLeader(i);
const isResponsible = (i) => !!db.prepare('SELECT 1 FROM deadline_responsible WHERE user_id=?').get(i.user.id);
/** Контроль дедлайнов (продление, закрытие просроченных): руководство, «Мониторинг и дедлайны», ответственные */
const canControl = (i) => isLeader(i) || isSenior(i) || can(i, 'monitor') || isResponsible(i);

/** Кнопки продления дедлайнов в «Инфо» — только старшему составу и только у открытой жалобы */
const extendRows = (i, c) => (isSenior(i) && c.status !== 'closed' ? [new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`c:xr:${c.thread_id}`).setLabel('Продлить дедлайн ответа').setEmoji('⏰').setStyle(ButtonStyle.Secondary),
  new ButtonBuilder().setCustomId(`c:xc:${c.thread_id}`).setLabel('Продлить дедлайн закрытия').setEmoji('⏰').setStyle(ButtonStyle.Secondary))] : []);
const deny = (i) => i.reply({ content: '⛔ Это действие доступно исполнителю жалобы и руководству.', ...EPH });
/** Переназначать — только старший состав от ЗГП: право «Распределение жалоб» (и «Полный доступ» у ГП) */
const canReassign = (i) => can(i, 'assign');
const denyReassign = (i) => i.reply({ content: '⛔ Нет прав: переназначать жалобы может руководство (от ЗГП).', ...EPH });

/** Действия, которые меняют жалобу: после них правим копии карточки на других серверах */
// rs (переназначение) сам рассылает новую карточку
const CHANGES = new Set(['sel', 'auto', 'acc', 'cm', 'xm']);

export async function handleComponent(client, i) {
  const [, action, tid] = i.customId.split(':');
  let failed = false;
  try {
    await handleComplaint(client, i);
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    // жалобу уже изменили в базе, а ответ на нажатие сорвался (Discord не дождался — «Unknown interaction»):
    // тогда правим и ту карточку, на которой нажали, иначе она остаётся с кнопками у закрытой жалобы
    if (CHANGES.has(action)) await refreshMessage(client, getComplaint(Number(tid)), failed ? null : i.message?.id).catch(() => {});
  }
}

/**
 * Нажали «Закрыть» / «Продлить» у уже закрытой жалобы. На карточке в канале просрочек — сразу показываем итог
 * («🟢 Жалоба №… — Удовлетворена»), убирая кнопки: так устаревшая карточка чинится сама, даже если бот не смог
 * обновить её раньше (например, не было доступа к каналу). В остальных местах — короткий ответ.
 */
function alreadyClosed(i, c) {
  if (i.isFromMessage?.() && i.message && isAlertMessage(i.message.id)) {
    return i.update({ embeds: [complaintEmbed(c)], components: [] });
  }
  // карточка в канале жалоб осталась с кнопками (когда-то не обновилась) — показываем на ней итог
  if (i.isFromMessage?.() && isComplaintCard(i.message?.id, c)) return i.update(messagePayload(c));
  return i.reply({ content: 'Жалоба уже закрыта.', ...EPH });
}

async function handleComplaint(client, i) {
  const [, action, tid, arg] = i.customId.split(':');
  const c = getComplaint(Number(tid));
  if (!c) return i.reply({ content: 'Жалоба не найдена.', ...EPH });

  // --- выбор исполнителя для новой жалобы ---
  if (['sel', 'auto', 'pg', 'ref'].includes(action)) {
    if (c.assignee_id || c.status === 'closed') return i.update(messagePayload(c));
    if (action === 'pg' || action === 'ref') return i.update(messagePayload(c, Number(arg)));
    if (!canAssign(i)) {
      return i.reply({ content: '⛔ Нет прав: назначать жалобы может руководство.', ...EPH });
    }
    // жалобу на сотрудника ОГП назначают те, кто её рассматривает по иерархии (и ГП с полным доступом)
    if (reviewerRanks(c) && !can(i, 'full') && !fitsRank(c, rankAnywhere(i.member)?.id)) {
      return i.reply({ content: `⛔ Назначать эту жалобу могут: ${reviewerNames(c).join(', ')}.`, ...EPH });
    }
    const userId = action === 'sel' ? i.values[0] : pickAuto(c);
    if (!userId) {
      return i.reply({
        content: reviewerRanks(c)
          ? `⛔ Нет доступных сотрудников, которые рассматривают эту жалобу (${reviewerNames(c).join(', ')}).`
          : 'Нет доступных прокуроров.',
        ...EPH,
      });
    }
    const why = ineligible(c, userId);
    if (why) return i.reply({ content: why, ...EPH });
    await i.update(messagePayload(assign(client, c, userId)));
    return linkAssignDM(client, c.thread_id);
  }

  // --- принять ---
  if (action === 'acc') {
    // принять может только тот, кому жалоба назначена
    if (i.user.id !== c.assignee_id) return i.reply({ content: '⛔ Нет прав: принять жалобу может только назначенный исполнитель.', ...EPH });
    if (c.status !== 'assigned') return i.update(messagePayload(c));
    db.prepare(`UPDATE complaints SET status='accepted', accepted_ts=? WHERE thread_id=?`).run(nowTs(), c.thread_id);
    return i.update(messagePayload(getComplaint(c.thread_id)));
  }

  // --- переназначить ---
  // список выбора появляется прямо под жалобой вместо её кнопок; «Отмена» возвращает кнопки
  const reassignRows = (page) => pickerRows(c.thread_id, page, 'c:rs', 'c:rp',
    [new ButtonBuilder().setCustomId(`c:rx:${c.thread_id}`).setLabel('Отмена').setStyle(ButtonStyle.Danger)], c, true);
  if (action === 're') {
    if (!canReassign(i)) return denyReassign(i);
    if (c.status === 'closed') return i.update(messagePayload(c));
    return i.update({ components: reassignRows(0) });
  }
  if (action === 'rp') {
    if (!canReassign(i)) return denyReassign(i);
    return i.update({ components: reassignRows(Number(arg)) });
  }
  if (action === 'rx') {
    if (!canReassign(i)) return denyReassign(i);
    return i.update(messagePayload(c));
  }
  if (action === 'rs') {
    if (!canReassign(i)) return denyReassign(i); // повторная проверка: не доверяем одному лишь показу списка
    if (c.status === 'closed') return i.update(messagePayload(c));
    // «Автоматически» — наименее загруженный подходящий прокурор, кроме текущего исполнителя
    const target = i.values[0] === 'auto' ? pickAuto(c, [c.assignee_id]) : i.values[0];
    if (!target) return i.reply({ content: 'Нет других подходящих прокуроров для этой жалобы.', ...EPH });
    const why = ineligible(c, target);
    if (why) return i.reply({ content: why, ...EPH });
    // переназначение — в канале только новое сообщение «📋 @новый, вам назначена жалоба!» (с уведомлением),
    // старая карточка удаляется; прежнему исполнителю меняется его ЛС (см. assign)
    const f = assign(client, c, target, i.values[0] === 'auto');
    const onCard = isComplaintCard(i.message?.id, c);
    await (onCard ? i.deferUpdate() : i.update({ content: `✅ Жалоба переназначена на <@${f.assignee_id}>.`, embeds: [], components: [] }));
    await deleteAll(client, 'complaint', c.thread_id);
    if (c.message_id) { // карточка, отправленная до синхронизации серверов
      const ch = await client.channels.fetch(complaintChannels()[0]).catch(() => null);
      await ch?.messages.delete(c.message_id).catch(() => {});
    }
    await repostCard(client, f);
    return;
  }

  // --- закрыть ---
  if (action === 'cl') {
    if (!canAct(i, c) && !canControl(i)) return deny(i);
    if (c.status === 'closed') return alreadyClosed(i, c);
    // статус — выбором из списка, а не текстом: опечатка («отказано», «не удовл») больше не срывает закрытие
    return i.showModal(new ModalBuilder().setCustomId(`c:cm:${c.thread_id}`).setTitle(isPetition(c) ? 'Закрытие ходатайства' : 'Закрытие жалобы').addLabelComponents(
      new LabelBuilder().setLabel('Ссылка на ответ').setTextInputComponent(
        new TextInputBuilder().setCustomId('link').setStyle(TextInputStyle.Short)
          .setPlaceholder('https://forum.gta5rp.com/threads/...').setRequired(true).setMaxLength(300)),
      new LabelBuilder().setLabel('Статус').setStringSelectMenuComponent(
        new StringSelectMenuBuilder().setCustomId('result').setPlaceholder('Выберите статус').addOptions(
          { label: words(c).satisfied, value: 'satisfied', emoji: '🟢' },
          { label: words(c).rejected, value: 'rejected', emoji: '🔴' }))));
  }
  if (action === 'cm') {
    if (!canAct(i, c) && !canControl(i)) return deny(i);
    if (c.status === 'closed') return alreadyClosed(i, c);
    const raw = i.fields.getTextInputValue('link').trim();
    // любая ссылка на форум: тема, сообщение (/threads/…/post-…, /posts/…), goto — в том числе внутри другого текста
    const link = /https?:\/\/(?:www\.)?forum\.gta5rp\.com\/[^\s<>"')\]]+/i.exec(raw)?.[0];
    if (!link) {
      console.warn(`Жалоба №${c.number} не закрыта: ссылка не на форум (${raw.slice(0, 80)})`);
      // «Post in thread '…'», «Тема '…'» — вставилась подпись ссылки вместо самой ссылки
      const caption = /^(post in thread|тема|сообщение в теме)\s*['«"]/i.test(raw);
      return i.reply({
        content: caption
          ? '⚠️ Вставилась подпись ссылки, а не сама ссылка. На форуме нажмите на номер ответа (#2, #3…) справа вверху сообщения и скопируйте адрес из адресной строки браузера.'
          : 'Ссылка должна вести на форум: https://forum.gta5rp.com/threads/...', ...EPH });
    }
    // ссылка на ДРУГУЮ жалобу — ошибка (перепутали вкладки). Ответ в теме «Постановления…» и ссылки на сообщение
    // (/posts/…, /goto/…) — принимаем: решения публикуют и там
    const linkThread = Number(/\/threads\/(?:[^/?#]*\.)?(\d+)/i.exec(link)?.[1] ?? 0);
    const otherComplaint = linkThread && linkThread !== c.thread_id
      ? db.prepare('SELECT number FROM complaints WHERE thread_id=?').get(linkThread) : null;
    if (otherComplaint) {
      console.warn(`Жалоба №${c.number} не закрыта: ссылка на другую жалобу №${otherComplaint.number ?? '?'} (${link.slice(0, 100)})`);
      return i.reply({ content: `⚠️ Ссылка ведёт на другую жалобу (№${otherComplaint.number ?? '?'}), а не на №${c.number ?? '?'}. Вставьте ссылку на ответ в теме этой жалобы: ${c.url}`, ...EPH });
    }
    // новый вид формы — выбор из списка; старая форма (открыта до обновления) — текст
    let result = null;
    try { result = i.fields.getStringSelectValues('result')[0] ?? null; } catch { /* старая форма */ }
    if (!result) {
      const raw = (() => { try { return i.fields.getTextInputValue('result'); } catch { return ''; } })().trim().toLowerCase();
      result = /^(не\s*удовл|откл|отказ)/.test(raw) ? 'rejected' : /^удовл/.test(raw) ? 'satisfied' : null;
    }
    if (!['satisfied', 'rejected'].includes(result)) result = null;
    if (!result) return i.reply({ content: 'Статус: «удовлетворена» или «отклонена».', ...EPH });
    db.prepare(`UPDATE complaints SET status='closed', result=?, close_url=?, closed_ts=? WHERE thread_id=?`)
      .run(result, link, nowTs(), c.thread_id);
    const f = getComplaint(c.thread_id);
    workChanged(client, f.assignee_id);
    if (i.isFromMessage() && isAlertMessage(i.message.id)) {
      // закрыли из канала просрочек: без отдельного ответа — сама карточка просрочки станет карточкой закрытой жалобы
      await i.deferUpdate();
      await refreshMessage(client, f);
    } else if (!i.inGuild()) {
      // закрыли кнопкой из ЛС-напоминания: в ЛС — итог, карточка на сервере — закрытая
      await (i.isFromMessage() ? i.update({ embeds: [complaintEmbed(f)], components: [] }) : i.reply({ embeds: [complaintEmbed(f)], ...EPH }));
      await refreshMessage(client, f).catch(() => {});
    } else {
      await (i.isFromMessage() ? i.update(messagePayload(f)) : i.reply({ ...messagePayload(f), ...EPH }));
    }
    await resolveAlerts(client, f, closedText(i.user.id), null, complaintEmbed(f));
    await refreshRepeatDependents(client, f.thread_id); // в «повторном обращении» других жалоб — уже с итогом
    return;
  }

  // --- инфо и продление дедлайнов ---
  if (action === 'inf') {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`c:det:${c.thread_id}`).setLabel('Краткое содержание').setEmoji('📄').setStyle(ButtonStyle.Secondary));
    return i.reply({ embeds: [infoEmbed(c)], components: [...extendRows(i, c), row], ...EPH });
  }
  // «Краткое содержание» (кнопка в «Инфо»): суть жалобы и требования заявителя из первого сообщения темы.
  // Дописывается в то же сообщение «Инфо» — оно и остаётся там же, под карточкой, где нажали «Инфо».
  if (action === 'det') {
    await i.deferUpdate();
    const info = EmbedBuilder.from(infoEmbed(c).toJSON()).setThumbnail('attachment://logo.webp');
    const text = await fetchFirstPost(c.url).catch(() => null);
    if (!text) return i.followUp({ content: '⚠️ Не удалось открыть тему жалобы на форуме. Попробуйте позже.', ...EPH });
    const r = await analyzeText(text, 'complaint', i.user.id, { paid: await mayUseAI(client, i) });
    const summary = resultEmbed({ title: docName(c), url: c.url, typeLabel: 'Краткое содержание', ...r, warnings: docWarnings(text) });
    return i.editReply({ embeds: [info, summary], components: extendRows(i, c), __noLogo: true });
  }
  if (action === 'xr' || action === 'xc') {
    if (!canControl(i)) return i.reply({ content: '⛔ Продлевать дедлайны может руководство.', ...EPH });
    if (c.status === 'closed') return alreadyClosed(i, c);
    return i.showModal(new ModalBuilder().setCustomId(`c:xm:${c.thread_id}:${action}`)
      .setTitle('Продление дедлайна').addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('hours').setLabel('Продлить на (часов)').setPlaceholder('Например: 12')
            .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(3))));
  }
  if (action === 'xm') {
    if (!canControl(i)) return i.reply({ content: '⛔ Продлевать дедлайны может руководство.', ...EPH });
    const h = Number(i.fields.getTextInputValue('hours'));
    if (!Number.isInteger(h) || h < 1 || h > 168) return i.reply({ content: 'Укажите целое число часов от 1 до 168.', ...EPH });
    const col = arg === 'xr' ? 'respond_by' : 'close_by';
    const flag = arg === 'xr' ? 'notified_respond' : 'notified_close';
    // уже просроченный срок продлеваем от текущего момента — иначе он сразу снова окажется просроченным
    db.prepare(`UPDATE complaints SET ${col}=MAX(${col}, ?)+?, ${flag}=0, last_nag_ts=NULL WHERE thread_id=?`).run(nowTs(), h * 3600, c.thread_id);
    const f = getComplaint(c.thread_id);
    await i.reply({ content: `✅ Дедлайн продлён на ${h} ч. Новый срок: ${msk(f[col])}.`, ...EPH });
    await refreshMessage(client, f);
    await resolveAlerts(client, f, extendedText(i.user.id, h, f[col]), arg === 'xr' ? 'respond' : 'close');
    return;
  }
}

/* ---------- опрос форума ---------- */
async function postComplaint(client, t) {
  // пункты жалобы: «Сведения о нарушителе» → уровень жалобы, «Сведения о заявителе» → имя заявителя
  let detailsFailed = 0;
  const { violator, applicant, petition, subject, addressee } = await fetchComplaintDetails(t.url)
    .catch((e) => { console.error(`complaint details №${t.number}: ${e.message} — назначу, когда форум ответит`); detailsFailed = 1; return {}; });
  const kind = petitionOf(t.title) || petition ? 'petition' : 'complaint';
  const to = kind === 'petition' ? addresseeIdOf(addressee) : null;
  const dup = isDuplicate(t.number, t.id, applicantFromTitle(t.title) ?? applicant) ? 1 : 0;
  // на кого жалоба по иерархии: ЗГП, прокурор… — тогда её получают только те, кто рассматривает эту должность
  const target = kind === 'petition' ? null : targetRankOf(violator);
  const restricted = target ? 1 : 0;
  db.prepare(`INSERT INTO complaints(thread_id,number,title,author,url,created_ts,duplicate,posted_ts,replies,violator,restricted,applicant,target_rank,details_failed,kind,subject,addressed_to)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(t.id, t.number, t.title, t.author, t.url, t.createdTs, dup, nowTs(), t.replies, violator ?? null, restricted,
      applicantFromTitle(t.title) ?? applicant ?? null, target, detailsFailed, kind,
      kind === 'petition' ? subject ?? petitionSubject(t.title) : null, to);
  if (to) console.log(`${docName(getComplaint(t.id))}: адресовано ${displayNameOf(to) ?? to}`);
  // автоназначение «сразу» — карточка выходит уже с исполнителем (настраивается в /settings).
  // Сведения о нарушителе не получены — сразу не назначаем: жалоба может быть на руководство (или на того, кому её дали бы)
  if (conf.autoAssignSec() === 0 && conf.automation() && !detailsFailed) {
    const uid = pickAuto(getComplaint(t.id));
    if (uid) assign(client, getComplaint(t.id), uid, true);
  }
  // во все каналы «Жалобы»; упоминается только назначенный исполнитель (в тексте карточки), без ролей
  const sent = await sendAll(client, complaintChannels(), () => messagePayload(getComplaint(t.id)), { kind: 'complaint', ref: t.id });
  if (sent[0]) db.prepare('UPDATE complaints SET message_id=? WHERE thread_id=?').run(sent[0].id, t.id);
  linkAssignDM(client, t.id);
  // дубликат номера — следом отдельное предупреждение, туда же, куда ушла карточка
  if (dup) await sendAll(client, sent.map((m) => m.channelId), { embeds: [duplicateEmbed(getComplaint(t.id))] }, { kind: 'dup', ref: t.id });
  // возможные основания для отказа (ст. 6 Регламента) — отдельной карточкой ниже, в фоне: проверка с ИИ идёт несколько секунд
  queueGrounds(getComplaint(t.id), () => refreshMessage(client, getComplaint(t.id)));
}

/* ---------- тема изменилась на форуме: исправили название (номер), поставили метку ---------- */
const DUP_TITLE = '⚠️ Дубликат номера жалобы!';
/**
 * Убрать предупреждение «Дубликат номера» под карточкой. Отправленные до 11.11.2026 бот не запоминал —
 * их ищем среди сообщений сразу после карточки.
 */
async function removeDupWarning(client, c, oldNumber) {
  await deleteAll(client, 'dup', c.thread_id);
  const cards = [...mirrorsOf('complaint', c.thread_id)];
  if (c.message_id && complaintChannels()[0] && !cards.some((m) => m.message_id === c.message_id)) {
    cards.push({ channel_id: complaintChannels()[0], message_id: c.message_id });
  }
  for (const m of cards) {
    try {
      const ch = await client.channels.fetch(m.channel_id);
      const after = await ch.messages.fetch({ after: m.message_id, limit: 15 });
      const warn = after.filter((x) => x.author.id === client.user.id && x.embeds[0]?.title === DUP_TITLE
        && (x.embeds[0]?.description ?? '').includes(`№${oldNumber ?? '?'}**`));
      // ближайшее к карточке — её предупреждение
      const own = [...warn.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp)[0];
      if (own) await own.delete();
    } catch { /* нет доступа или уже удалено */ }
  }
}

/** Пересчитать «дубликат» у открытых жалоб с номером number; изменилось — карточка и предупреждение тоже */
async function recheckDuplicates(client, number, oldNumbers = {}) {
  if (!number) return;
  for (const c of db.prepare(`SELECT * FROM complaints WHERE number=? AND status IN ('new','assigned','accepted')`).all(number)) {
    const dup = isDuplicate(c.number, c.thread_id, c.applicant) ? 1 : 0;
    if (dup === c.duplicate) continue;
    db.prepare('UPDATE complaints SET duplicate=? WHERE thread_id=?').run(dup, c.thread_id);
    const f = getComplaint(c.thread_id);
    if (!dup) await removeDupWarning(client, f, oldNumbers[c.thread_id] ?? c.number);
    else {
      const chs = mirrorsOf('complaint', c.thread_id).map((m) => m.channel_id);
      await sendAll(client, chs.length ? chs : complaintChannels().slice(0, 1), { embeds: [duplicateEmbed(f)] }, { kind: 'dup', ref: c.thread_id });
    }
    await refreshMessage(client, f).catch(() => {});
  }
}

/**
 * Тема из списка раздела (или открытая напрямую): название, метка и закрытие на форуме.
 * Название поменяли (исправили номер, «в» → «ОБРАЩЕНИЕ … №582 …») — новый номер в базе и в карточке,
 * пересчёт дубликатов и оснований для отказа. Метка или закрытие изменились — перерисовать жалобы,
 * у которых эта жалоба упомянута как «повторное обращение».
 */
export async function syncThread(client, t) {
  const c = getComplaint(t.id);
  if (!c || c.status === 'old') return;
  const label = t.label ?? null;
  const locked = t.locked ? 1 : 0;
  const renamed = !!t.title && t.title !== c.title;
  const marked = label !== (c.forum_label ?? null) || locked !== (c.forum_locked ?? 0);
  if (!renamed && !marked) return;
  db.prepare('UPDATE complaints SET forum_label=?, forum_locked=? WHERE thread_id=?').run(label, locked, c.thread_id);
  if (renamed) {
    const number = t.number ?? null;
    console.log(`Жалоба ${c.thread_id}: название на форуме изменено («${c.title}» → «${t.title}»)`);
    db.prepare('UPDATE complaints SET title=?, number=?, applicant=COALESCE(?, applicant) WHERE thread_id=?')
      .run(t.title, number, applicantFromTitle(t.title), c.thread_id);
    if (number !== c.number) {
      console.log(`Жалоба ${c.thread_id}: номер №${c.number ?? '?'} → №${number ?? '?'}`);
      await recheckDuplicates(client, number, { [c.thread_id]: c.number });
      await recheckDuplicates(client, c.number); // у второй жалобы со старым номером пометка могла стать лишней
    }
    const f = getComplaint(c.thread_id);
    await refreshMessage(client, f).catch(() => {});
    // заголовок входит в проверку «а» — проверить заново
    if (['new', 'assigned', 'accepted'].includes(f.status)) queueGrounds(f, () => refreshMessage(client, getComplaint(f.thread_id)), true);
  }
  if (marked || renamed) await refreshRepeatDependents(client, c.thread_id);
}

/** Перерисовать карточки, где жалоба tid упомянута как «повторное обращение» (её закрыли, отклонили, изменили) */
/**
 * Автозакрытие: тему на форуме покрасили («Рассмотрено» → удовлетворена, «Отказано» → отклонена) 24 ч назад,
 * а в боте жалоба открыта. Закрывается так же, как кнопкой «Закрыть»: карточка — закрытая, напоминания прекращаются,
 * карточка в канале просрочек — «закрыта на форуме». Ссылка на ответ — последний ответ в теме.
 */
export async function closeFromForum(client, c) {
  const result = /отказ/i.test(c.painted_label ?? '') ? 'rejected' : 'satisfied';
  const r = db.prepare(`UPDATE complaints SET status='closed', result=?, close_url=?, closed_ts=?
    WHERE thread_id=? AND status IN ('assigned','accepted')`).run(result, c.last_post_url ?? c.url, nowTs(), c.thread_id);
  if (!r.changes) return false; // уже закрыли вручную
  const f = getComplaint(c.thread_id);
  workChanged(client, f.assignee_id);
  console.log(`Жалоба №${c.number} закрыта автоматически: на форуме «${c.painted_label}» с ${msk(c.painted_ts)}, прошло 24 ч`);
  await refreshMessage(client, f).catch((e) => console.error(`карточка №${c.number}: ${e.message}`));
  await resolveAlerts(client, f, closedText(null), null, complaintEmbed(f)).catch(() => {});
  await refreshRepeatDependents(client, f.thread_id).catch(() => {});
  return true;
}

export async function refreshRepeatDependents(client, tid) {
  for (const d of repeatDependents(tid)) await refreshMessage(client, d).catch(() => {});
}

/** При первом запуске свежие жалобы без ответа (моложе срока ответа) всё равно публикуются */
const SEED_RECENT_H = Number(process.env.SEED_RECENT_HOURS ?? 12);

/** Сколько страниц раздела максимум листать, догоняя жалобы после простоя (~20 тем на странице) */
const CATCHUP_PAGES = 10;

/**
 * Жалобы старше этой отметки бот не публикует сам (они были до его первого запуска).
 * Для баз, созданных до появления отметки, — самая свежая из «старых» жалоб.
 */
function baselineTs() {
  const v = getSetting('baseline_ts');
  if (v) return Number(v);
  const b = db.prepare(`SELECT MAX(created_ts) ts FROM complaints WHERE status='old'`).get().ts ?? 0;
  setSetting('baseline_ts', String(b));
  return b;
}

/**
 * Темы с форума, начиная с первой страницы. Раздел отсортирован по дате создания, поэтому после простоя
 * листаем дальше, пока не дойдём до тем, созданных до последней успешной проверки.
 */
async function fetchSince(forumUrl, since) {
  const all = [];
  for (let p = 1; p <= CATCHUP_PAGES; p++) {
    const page = await fetchPage(forumUrl, p);
    // за последней страницей форум снова отдаёт последнюю — значит, дальше листать некуда
    if (!page.length || page.every((t) => all.some((x) => x.id === t.id))) break;
    all.push(...page);
    if (!since || Math.min(...page.map((t) => t.createdTs)) <= since) break;
  }
  return uniqueThreads(all);
}

let running = false;
/** Один проход опроса. Возвращает число новых жалоб. */
export async function poll(client, forumUrl) {
  if (running) return 0;
  running = true;
  try {
    const started = nowTs();
    const since = Number(getSetting('last_poll_ts') || 0);
    const threads = await fetchSince(forumUrl, since);

    // Первый запуск: старые и уже обработанные темы запоминаем, но не рассылаем
    if (getSetting('seeded') !== '1') {
      const ins = db.prepare(`INSERT OR IGNORE INTO complaints(thread_id,number,title,author,url,created_ts,status)
                              VALUES(?,?,?,?,?,?,'old')`);
      const border = started - SEED_RECENT_H * 3600;
      for (const t of threads) {
        if (t.locked || t.replies > 0 || t.createdTs < border) ins.run(t.id, t.number, t.title, t.author, t.url, t.createdTs);
      }
      setSetting('baseline_ts', String(border));
      setSetting('seeded', '1');
    }

    if (!complaintChannels().length) return 0; // канал не настроен — отметку не двигаем, после /setup жалобы догонятся
    const known = db.prepare('SELECT 1 FROM complaints WHERE thread_id=?');
    // уже известные темы: исправленное название (номер), метка на форуме
    for (const t of threads) {
      if (known.get(t.id)) await syncThread(client, t).catch((e) => console.error(`тема ${t.id}:`, e.message));
    }
    const base = baselineTs();
    const fresh = threads.filter((t) => !t.locked && t.createdTs > base && !known.get(t.id)).sort((a, b) => a.id - b.id);
    if (fresh.length) {
      for (const t of fresh) await postComplaint(client, t);
      // после простоя запоминаем, что догнали, — это покажет /force_parse
      if (since && started - since > 300) {
        setSetting('last_catchup', JSON.stringify({ ts: started, from: since, numbers: fresh.map((t) => t.number ?? '?') }));
        console.log(`После простоя с ${msk(since)} MSK опубликовано пропущенных жалоб: ${fresh.length}`);
      }
    }
    setSetting('last_poll_ts', String(started));
    return fresh.length;
  } finally {
    running = false;
  }
}

/** Номер не узнали (название с «#717» вместо «№717») — берём из названия; при запуске, только где номера нет */
export function fillMissingNumbers() {
  let n = 0;
  for (const r of db.prepare('SELECT thread_id, title FROM complaints WHERE number IS NULL AND title IS NOT NULL').all()) {
    const num = numberOf(r.title);
    if (num) { db.prepare('UPDATE complaints SET number=? WHERE thread_id=?').run(num, r.thread_id); n++; }
  }
  if (n) console.log(`Номер из названия темы восстановлен у жалоб: ${n}`);
  return n;
}

/** Иерархию поменяли — пересчитать, на кого открытые жалобы, и обновить их карточки */
export async function recomputeTargets(client) {
  for (const c of db.prepare("SELECT thread_id, violator, target_rank, kind FROM complaints WHERE status IN ('new','assigned','accepted')").all()) {
    const t = c.kind === 'petition' ? null : targetRankOf(c.violator);
    if (t === c.target_rank) continue;
    db.prepare('UPDATE complaints SET target_rank=?, restricted=? WHERE thread_id=?').run(t, t ? 1 : 0, c.thread_id);
    await refreshMessage(client, getComplaint(c.thread_id)).catch(() => {});
    await fixAssignee(client, getComplaint(c.thread_id)).catch((e) => console.error(`исполнитель жалобы: ${e.message}`));
  }
}

/**
 * Стало известно, на кого жалоба (сведения пришли позже, нарушитель исправил текст, поменяли иерархию), а исполнитель
 * ей больше не подходит — сам обвиняемый или не рассматривает эту должность: передаём подходящему, как автоназначение.
 * Отпуск и «распределение выключено» не трогаем — это решают передача при отпуске и руководство.
 */
export async function fixAssignee(client, c) {
  if (!c?.assignee_id || !['assigned', 'accepted'].includes(c.status)) return false;
  const accused = accusedIds(c.violator).includes(c.assignee_id);
  const rank = db.prepare('SELECT rank_id FROM prosecutors WHERE user_id=?').get(c.assignee_id)?.rank_id;
  if (!accused && fitsRank(c, rank)) return false;
  const why = accused ? 'исполнитель — сам обвиняемый' : `её рассматривают: ${reviewerNames(c).join(', ') || '—'}`;
  const to = conf.automation() ? pickAuto(c, [c.assignee_id]) : null;
  const was = displayNameOf(c.assignee_id) ?? c.assignee_id;
  if (!to) {
    console.warn(`Жалоба №${c.number}: исполнитель ${was} не подходит (${why}) — ${conf.automation() ? 'передать некому' : 'автоматика выключена'}, переназначьте вручную`);
    return false;
  }
  console.log(`Жалоба №${c.number}: исполнитель ${was} не подходит (${why}) — передана ${displayNameOf(to) ?? to}`);
  await reassign(client, c, to, true);
  return true;
}

/**
 * Жалоба, у которой при публикации не открылись сведения с форума: пробуем снова (из автоназначения).
 * Возвращает свежую жалобу, если её уже можно назначать, или null — подождать ещё.
 */
export async function retryDetails(client, c) {
  if (!c.details_failed) return c;
  const d = await fetchComplaintDetails(c.url).catch(() => null);
  if (d) {
    const kind = petitionOf(c.title) || d.petition ? 'petition' : 'complaint';
    const target = kind === 'petition' ? null : targetRankOf(d.violator);
    db.prepare('UPDATE complaints SET violator=?, target_rank=?, restricted=?, applicant=COALESCE(applicant, ?), details_failed=0, kind=?, subject=?, addressed_to=? WHERE thread_id=?')
      .run(d.violator ?? null, target, target ? 1 : 0, d.applicant ?? null, kind, kind === 'petition' ? d.subject ?? petitionSubject(c.title) : null,
        kind === 'petition' ? addresseeIdOf(d.addressee) : null, c.thread_id);
    const f = getComplaint(c.thread_id);
    console.log(`Жалоба №${c.number}: сведения с форума получены${target ? ` — на ${rankById(target)?.name}` : ''}`);
    await refreshMessage(client, f).catch(() => {});
    return f;
  }
  if (nowTs() - (c.posted_ts ?? 0) < DETAILS_WAIT_SEC) return null;
  db.prepare('UPDATE complaints SET details_failed=0 WHERE thread_id=?').run(c.thread_id);
  console.warn(`Жалоба №${c.number}: форум не отдаёт сведения о нарушителе ${DETAILS_WAIT_SEC / 60} мин — назначаю без них, проверьте вручную`);
  return getComplaint(c.thread_id);
}

/**
 * Жалобы, сохранённые до появления ходатайств (kind пустой): по названию темы «Ходатайство…» — ходатайство
 * (о чём — из текста темы), остальные — жалобы. Карточки ходатайств перерисовываются (и закрытые тоже).
 */
export async function classifyStored(client) {
  const rows = db.prepare('SELECT * FROM complaints WHERE kind IS NULL').all();
  if (!rows.length) return 0;
  const pets = rows.filter((c) => c.status !== 'old' && petitionOf(c.title));
  const set = db.prepare("UPDATE complaints SET kind='complaint' WHERE thread_id=?");
  for (const c of rows) if (!pets.includes(c)) set.run(c.thread_id);
  for (const c of pets) {
    const d = await fetchComplaintDetails(c.url).catch(() => null);
    db.prepare("UPDATE complaints SET kind='petition', subject=?, target_rank=NULL, restricted=0 WHERE thread_id=?")
      .run(d?.subject ?? petitionSubject(c.title), c.thread_id);
    await refreshMessage(client, getComplaint(c.thread_id)).catch(() => {});
  }
  if (pets.length) console.log(`Ходатайства среди сохранённых жалоб: ${pets.map((c) => docName({ ...c, kind: "petition" })).join(", ")}`);
  return pets.length;
}

/** Перерисовывает карточки жалоб в работе — после обновления бота они сразу в новом виде */
export async function refreshOpenCards(client) {
  for (const c of db.prepare(`SELECT * FROM complaints WHERE status IN ('new','assigned','accepted') AND message_id IS NOT NULL`).all()) {
    await refreshMessage(client, c).catch(() => {});
  }
}

/**
 * Карточки закрытых жалоб, которые остались с кнопками: закрытие прошло, а правка карточки сорвалась
 * (сбой сети, Discord не дождался ответа). Просматривает последние сообщения каналов жалоб — при запуске бота.
 */
export async function healClosedCards(client, perChannel = 500) {
  let fixed = 0;
  for (const chId of complaintChannels()) {
    const ch = await client.channels.fetch(chId).catch(() => null);
    if (!ch?.messages) continue;
    let before;
    for (let seen = 0; seen < perChannel; seen += 100) {
      const batch = await ch.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
      if (!batch?.size) break;
      before = batch.last().id;
      for (const m of batch.values()) {
        if (m.author.id !== client.user.id || !m.components.length) continue;
        const ref = mirrorByMessage(m.id);
        const c = ref?.kind === 'complaint' ? getComplaint(Number(ref.ref))
          : db.prepare('SELECT * FROM complaints WHERE message_id=?').get(m.id);
        if (c?.status !== 'closed') continue;
        await m.edit(messagePayload(c)).then(() => { fixed++; }).catch((e) => console.error(`карточка №${c.number}: ${e.message}`));
      }
    }
  }
  if (fixed) console.log(`Исправлено карточек закрытых жалоб, оставшихся с кнопками: ${fixed}`);
  return fixed;
}

/** Для уже опубликованных жалоб без имени заявителя: берём его из текста жалобы и обновляем карточки */
export async function backfillApplicants(client) {
  const rows = db.prepare(`SELECT * FROM complaints WHERE applicant IS NULL AND status IN ('new','assigned','accepted','closed')
                           AND message_id IS NOT NULL ORDER BY thread_id DESC LIMIT 50`).all();
  for (const c of rows) {
    const d = await fetchComplaintDetails(c.url).catch(() => ({}));
    const name = applicantFromTitle(c.title) ?? d.applicant;
    if (!name) continue;
    db.prepare('UPDATE complaints SET applicant=? WHERE thread_id=?').run(name, c.thread_id);
    await refreshMessage(client, getComplaint(c.thread_id)).catch(() => {});
  }
  return rows.length;
}

/** Последнее «догоняние» после простоя: { ts, from, numbers } или null */
export const lastCatchup = () => {
  try { return JSON.parse(getSetting('last_catchup') || 'null'); } catch { return null; }
};

/**
 * Публикует жалобу по номеру, если бот её пропустил (например, она появилась до первого запуска бота).
 * Ищет на первых 3 страницах раздела. Возвращает текст результата.
 */
/**
 * Открыть закрытую в боте жалобу заново: «В работе» у того же исполнителя (без исполнителя — ждёт назначения).
 * Итог и ссылка на ответ стираются, сроки прежние; просрочки, о которых уже писали, повторно не приходят.
 */
async function reopenComplaint(client, c, byId) {
  // покраска на форуме остаётся, но жалобу открыли вручную — автозакрытие по ней не сработает, пока тему не перекрасят
  // не принимали («Принять» не нажимали) — снова «Назначена», а не «В работе»
  db.prepare(`UPDATE complaints SET status=?, result=NULL, close_url=NULL, closed_ts=NULL, painted_ts=NULL WHERE thread_id=?`)
    .run(!c.assignee_id ? 'new' : c.accepted_ts ? 'accepted' : 'assigned', c.thread_id);
  const f = getComplaint(c.thread_id);
  workChanged(client, f.assignee_id);
  console.log(`Жалоба №${c.number} (${c.thread_id}) открыта заново — ${byId}; была: ${RESULTS[c.result] ?? 'закрыта'}`);
  await refreshMessage(client, f); // закрытая карточка снова с кнопками; удалённую — публикует заново
  await refreshRepeatDependents(client, f.thread_id);
  return f;
}

export async function publishByNumber(client, forumUrl, number, byId = null) {
  const chIds = complaintChannels();
  if (!chIds.length) return 'Канал жалоб не настроен: `/setup panel:Жалобы`.';
  // закрытая в боте жалоба с этим номером — открыть заново (последняя закрытая, если номер повторялся)
  const closed = db.prepare(`SELECT * FROM complaints WHERE number=? AND status='closed' ORDER BY closed_ts DESC`).all(number);
  const openSame = db.prepare(`SELECT * FROM complaints WHERE number=? AND status IN ('new','assigned','accepted')`).get(number);
  if (closed.length && !openSame) {
    const f = await reopenComplaint(client, closed[0], byId);
    const url = messageUrl(client, 'complaint', f.thread_id);
    return `✅ Жалоба №${number} открыта заново — ${f.assignee_id ? `в работе у <@${f.assignee_id}>` : 'ждёт назначения'}.` +
      `\nБыла закрыта как «${RESULTS[closed[0].result] ?? 'закрыта'}»; сроки прежние, продлить — в «Инфо».` +
      (url ? `\n[Карточка](${url})` : '') +
      (closed.length > 1 ? `\n⚠️ Закрытых жалоб с этим номером ${closed.length} — открыта последняя закрытая: [тема](${f.url}).` : '');
  }
  // жалоба с этим номером уже открыта в боте — форум не ищем (она могла уйти дальше 3-й страницы)
  const t = openSame ? null : (await fetchThreads(forumUrl, 3)).find((x) => x.number === number);
  if (!openSame && !t) return `Жалоба №${number} не найдена на первых 3 страницах форума.`;
  const row = openSame ?? getComplaint(t.id);
  if (row && row.status !== 'old') {
    // открытая жалоба, чью карточку удалили из канала, — вернуть карточку
    const before = mirrorsOf('complaint', row.thread_id).map((m) => m.message_id).join();
    await refreshMessage(client, row);
    const after = mirrorsOf('complaint', row.thread_id).map((m) => m.message_id).join();
    if (after !== before) return `✅ Карточка жалобы №${number} была удалена из канала — опубликована заново.`;
    return `Жалоба №${number} уже есть в канале жалоб (статус: ${STATUS_TEXT[row.status] ?? row.status}).`;
  }
  if (t.locked) return `Жалоба №${number} уже закрыта на форуме — публиковать нечего.`;
  while (running) await new Promise((r) => setTimeout(r, 300)); // не пересекаемся с опросом
  running = true;
  try {
    if (row) db.prepare('DELETE FROM complaints WHERE thread_id=?').run(t.id);
    await postComplaint(client, t);
  } finally {
    running = false;
  }
  return `✅ Жалоба №${number} опубликована в ${chIds.map((x) => `<#${x}>`).join(', ')}.`;
}

/**
 * Открытые жалобы после обновления правил: заявитель — из названия темы, форма (п. «а») — по новой проверке.
 * Изменилось — карточка правится на месте (без нового сообщения).
 */
export async function recheckOpenComplaints(client) {
  let n = 0;
  for (const c of db.prepare(`SELECT * FROM complaints WHERE status IN ('new','assigned','accepted')`).all()) {
    const name = applicantFromTitle(c.title);
    const renamed = !!name && name !== c.applicant;
    if (renamed) db.prepare('UPDATE complaints SET applicant=? WHERE thread_id=?').run(name, c.thread_id);
    const form = await recheckForm(c).catch(() => false);
    // нарушитель и «на кого» жалоба — заново с форума (распознавание улучшается)
    const violator = (await fetchComplaintDetails(c.url).catch(() => null))?.violator;
    const target = isPetition(c) ? null : violator ? targetRankOf(violator) : c.target_rank;
    const moved = !!violator && (violator !== c.violator || target !== c.target_rank);
    if (moved) db.prepare('UPDATE complaints SET violator=?, target_rank=?, restricted=?, details_failed=0 WHERE thread_id=?').run(violator, target, target ? 1 : 0, c.thread_id);
    if (renamed || form || moved) { n++; await refreshMessage(client, getComplaint(c.thread_id)).catch(() => {}); }
    // исполнитель больше не подходит (обвиняемый, не та должность) — передаём
    if (moved) await fixAssignee(client, getComplaint(c.thread_id)).catch((e) => console.error(`исполнитель жалобы №${c.number}: ${e.message}`));
  }
  if (n) console.log(`Открытые жалобы перепроверены: обновлено карточек ${n}`);
  return n;
}
