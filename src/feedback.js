import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, LabelBuilder, ModalBuilder, StringSelectMenuBuilder,
  TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { db } from './db.js';
import { can } from './access.js';
import { C, EPH, nowTs, safeText, stamp } from './util.js';

/**
 * Обратная связь в канале-форуме: закреплённая тема с кнопками «Предложение» и «Сообщить об ошибке».
 * Обращение — про бота или про работу ОГП (выбирается в форме, у темы свой тег), отдельной темой форума
 * с карточкой и голосованием реакциями 👍/👎.
 * Статус (принято, сделано, отклонено) ставит руководство кнопками под карточкой — меняются тег и карточка,
 * автору приходит упоминание в теме.
 */
db.exec(`CREATE TABLE IF NOT EXISTS feedback (
  thread_id TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT, body TEXT, steps TEXT,
  status TEXT NOT NULL DEFAULT 'new', created_ts INTEGER, decided_by TEXT, decided_ts INTEGER)`);
try { db.exec('ALTER TABLE feedback ADD COLUMN area TEXT'); } catch { /* уже есть */ }

const KIND = {
  idea: { name: 'Предложение', emoji: '💡', color: C.info },
  bug: { name: 'Ошибка', emoji: '🐞', color: C.danger },
};
/** О чём обращение — чтобы сразу было видно, про бота или нет */
const AREA = {
  bot: { name: 'Бот', emoji: '🤖', hint: 'команды, кнопки, карточки, уведомления' },
  ogp: { name: 'Работа ОГП', emoji: '🏛️', hint: 'порядок работы, регламент, организация' },
};
const STATE = {
  new: { name: 'На рассмотрении', emoji: '🕓' },
  accepted: { name: 'Принято', emoji: '✅', color: C.success },
  done: { name: 'Сделано', emoji: '🛠️', color: C.success },
  rejected: { name: 'Отклонено', emoji: '❌', color: C.muted },
};
/** Теги форума: тип обращения и итог. Создаются ботом, если у него есть право «Управлять каналами». */
const TAGS = [
  ['idea', '💡', 'Предложение'], ['bug', '🐞', 'Ошибка'], ['bot', '🤖', 'Бот'], ['ogp', '🏛️', 'Работа ОГП'],
  ['accepted', '✅', 'Принято'], ['done', '🛠️', 'Сделано'], ['rejected', '❌', 'Отклонено'],
];
const canDecide = (i) => can(i, 'setup') || can(i, 'full');
const lastPost = new Map(); // не чаще раза в 2 минуты от одного человека

/* ---------- закреплённая тема с кнопками ---------- */
export const feedbackPanelPayload = () => ({
  embeds: [new EmbedBuilder().setColor(C.info).setTitle('📮 Предложения и ошибки')
    .setDescription([
      '**💡 Предложение** — идея, как улучшить работу ОГП или бота.',
      '**🐞 Ошибка** — что-то работает не так.',
      '',
      'В форме выберите, о чём обращение: **🤖 Бот** или **🏛️ Работа ОГП** — у темы будет свой тег.',
      'Каждое обращение станет отдельной темой. Голосуйте реакциями 👍 / 👎 — так видно, что важнее.',
    ].join('\n'))
    .setFooter({ text: stamp() })],
  components: [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('fb:new:idea').setLabel('Предложение').setEmoji('💡').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('fb:new:bug').setLabel('Сообщить об ошибке').setEmoji('🐞').setStyle(ButtonStyle.Danger))],
});

/** Теги форума по ключу; недостающие бот пытается создать */
async function ensureTags(forum) {
  const have = () => Object.fromEntries(TAGS.map(([k, , n]) => [k, forum.availableTags.find((t) => t.name === n)?.id]).filter(([, id]) => id));
  if (TAGS.every(([, , n]) => forum.availableTags.some((t) => t.name === n))) return have();
  try {
    const add = TAGS.filter(([, , n]) => !forum.availableTags.some((t) => t.name === n))
      .map(([, emoji, name]) => ({ name, emoji: { name: emoji }, moderated: !['Предложение', 'Ошибка', 'Бот', 'Работа ОГП'].includes(name) }));
    forum = await forum.setAvailableTags([...forum.availableTags, ...add].slice(0, 20), 'Теги обратной связи');
  } catch (e) { console.warn(`Форум ${forum.id}: теги не созданы (${e.message}) — темы будут без тегов`); }
  return have();
}

/** /setup panel:Обратная связь — закреплённая тема с кнопками. Возвращает id темы (в ней сообщение панели). */
export async function setupFeedback(forum) {
  if (forum.type !== ChannelType.GuildForum) throw new Error('нужен канал-форум');
  await ensureTags(forum);
  const thread = await forum.threads.create({ name: '📮 Предложения и ошибки — начните здесь', message: feedbackPanelPayload() });
  await thread.pin().catch((e) => console.warn(`Обратная связь: тема не закреплена (${e.message})`));
  // в теме-панели пишут только кнопками; обращения — отдельными темами
  await thread.setLocked(true).catch(() => {});
  return thread;
}

/* ---------- обращение ---------- */
const field = (id, label, style, { required = true, max, placeholder } = {}) => {
  const t = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(required);
  if (max) t.setMaxLength(max);
  if (placeholder) t.setPlaceholder(placeholder);
  return new LabelBuilder().setLabel(label).setTextInputComponent(t);
};
const modal = (kind) => {
  const m = new ModalBuilder().setCustomId(`fb:sub:${kind}`).setTitle(kind === 'bug' ? 'Сообщить об ошибке' : 'Предложение');
  m.addLabelComponents(
    new LabelBuilder().setLabel('О чём обращение').setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('area')
      .setPlaceholder('Бот или работа ОГП').addOptions(Object.entries(AREA).map(([value, a]) => ({
        label: a.name, value, emoji: a.emoji, description: a.hint })))),
    field('title', 'Коротко, о чём', TextInputStyle.Short, { max: 80, placeholder: kind === 'bug' ? 'Карточка жалобы не обновилась' : 'Добавить фильтр в /cases' }),
    field('body', kind === 'bug' ? 'Что не так и как должно быть' : 'Что предлагаете и зачем', TextInputStyle.Paragraph, { max: 1500 }));
  if (kind === 'bug') {
    m.addLabelComponents(field('steps', 'Где и как повторить (необязательно)', TextInputStyle.Paragraph,
      { required: false, max: 800, placeholder: 'Где, когда, ссылка на скриншот' }));
  }
  return m;
};

function cardEmbed(f) {
  const k = KIND[f.kind];
  const s = STATE[f.status];
  const a = AREA[f.area];
  return new EmbedBuilder().setColor(s.color ?? k.color).setTitle(`${k.emoji} ${safeText(f.title)}`.slice(0, 256))
    .setDescription([
      safeText(f.body),
      ...(f.steps ? ['', `**Как повторить:** ${safeText(f.steps)}`] : []),
      '',
      ...(a ? [`**О чём:** ${a.emoji} ${a.name}`] : []),
      `**Автор:** <@${f.user_id}>`,
      `**Статус:** ${s.emoji} ${s.name}${f.decided_by ? ` — <@${f.decided_by}>` : ''}`,
    ].join('\n').slice(0, 4000))
    .setFooter({ text: `${k.name} • ${stamp(f.decided_ts ?? f.created_ts)}` });
}
const decideRow = (f) => [new ActionRowBuilder().addComponents(
  ...['accepted', 'done', 'rejected'].map((st) => new ButtonBuilder().setCustomId(`fb:st:${st}`)
    .setLabel(STATE[st].name).setEmoji(STATE[st].emoji)
    .setStyle(st === 'rejected' ? ButtonStyle.Secondary : ButtonStyle.Success).setDisabled(f.status === st)))];
const cardPayload = (f) => ({ embeds: [cardEmbed(f)], components: ['done', 'rejected'].includes(f.status) ? [] : decideRow(f) });

async function submit(client, i, kind) {
  const wait = 120 - Math.floor((Date.now() - (lastPost.get(i.user.id) ?? 0)) / 1000);
  if (wait > 0) return i.reply({ content: `Следующее обращение можно отправить через ${wait} с.`, ...EPH });
  // форум — тот, где стоит кнопка (тема-панель лежит в нём)
  const forum = i.channel?.parent;
  if (forum?.type !== ChannelType.GuildForum) return i.reply({ content: 'Кнопка должна стоять в канале-форуме: /setup panel:Обратная связь.', ...EPH });
  await i.deferReply(EPH);
  lastPost.set(i.user.id, Date.now());
  const f = {
    kind, user_id: i.user.id, status: 'new', created_ts: nowTs(),
    area: AREA[i.fields.getStringSelectValues('area')[0]] ? i.fields.getStringSelectValues('area')[0] : null,
    title: i.fields.getTextInputValue('title').trim(), body: i.fields.getTextInputValue('body').trim(),
    steps: kind === 'bug' ? i.fields.getTextInputValue('steps').trim() || null : null,
  };
  const tags = await ensureTags(forum);
  const thread = await forum.threads.create({
    name: `${KIND[kind].emoji} ${f.title}`.slice(0, 100),
    appliedTags: [tags[kind], tags[f.area]].filter(Boolean),
    // автор упомянут — он подписан на тему и видит ответы
    message: { content: `<@${i.user.id}>`, ...cardPayload(f), allowedMentions: { users: [i.user.id] } },
  });
  db.prepare(`INSERT INTO feedback(thread_id,kind,user_id,title,body,steps,status,created_ts,area) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(thread.id, kind, f.user_id, f.title, f.body, f.steps, f.status, f.created_ts, f.area);
  const starter = await thread.fetchStarterMessage().catch(() => null);
  for (const r of ['👍', '👎']) await starter?.react(r).catch(() => {});
  return i.editReply(`✅ Обращение создано: <#${thread.id}>`);
}

async function setStatus(client, i, status) {
  if (!canDecide(i)) return i.reply({ content: '⛔ Статус обращения меняет руководство.', ...EPH });
  const f0 = db.prepare('SELECT * FROM feedback WHERE thread_id=?').get(i.channelId);
  if (!f0) return i.reply({ content: 'Обращение не найдено.', ...EPH });
  db.prepare('UPDATE feedback SET status=?, decided_by=?, decided_ts=? WHERE thread_id=?').run(status, i.user.id, nowTs(), f0.thread_id);
  const f = db.prepare('SELECT * FROM feedback WHERE thread_id=?').get(f0.thread_id);
  await i.update(cardPayload(f));
  const thread = i.channel;
  const tags = await ensureTags(thread.parent);
  const stateTags = ['accepted', 'done', 'rejected'].map((k) => tags[k]).filter(Boolean);
  const keep = thread.appliedTags.filter((t) => !stateTags.includes(t));
  await thread.setAppliedTags([...keep, tags[status]].filter(Boolean).slice(0, 5)).catch(() => {});
  await thread.send({ content: `<@${f.user_id}>, статус обращения: ${STATE[status].emoji} **${STATE[status].name}** — <@${i.user.id}>.` });
  // итог — тему закрываем для новых сообщений, но не прячем
  if (['done', 'rejected'].includes(status)) await thread.setLocked(true).catch(() => {});
}

export async function handleFeedback(client, i) {
  const [, action, arg] = i.customId.split(':');
  if (action === 'new' && KIND[arg]) return i.showModal(modal(arg));
  if (action === 'sub' && KIND[arg]) return submit(client, i, arg);
  if (action === 'st' && STATE[arg]) return setStatus(client, i, arg);
}
