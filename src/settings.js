import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, GatewayIntentBits, MessageFlags, ModalBuilder, RoleSelectMenuBuilder,
  SectionBuilder, SeparatorBuilder, StringSelectMenuBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
} from 'discord.js';
import { db, getSetting, setSetting } from './db.js';
import { PERMS, can, notifyAccessChange, roleIdsWith, setRolesFor, userIdsWith } from './access.js';
import { addRank, moveRank, rankById, rankByName, ranks, removeRank, resetHierarchy, setKeywordsOf, setReviews, targetsOf } from './hierarchy.js';
import { applyHierarchy } from './staff.js';
import { autoAssignText, conf, setConf } from './config.js';
import { FORUM_URL, registerCommands } from './admin.js';
import { C, EPH } from './util.js';
import { deleteForm, formLine, listForms } from './forms.js';
import { allowGuild, disallowGuild, leaveIfForeign, mainGuildId, storedGuilds } from './guard.js';
import { autosetup } from './autosetup.js';
import { faq } from './faq.js';
import { poll } from './complaints.js';
import { syncPeople } from './people.js';
import { mentorResponsible, mentorRoleId, setMentorResponsible, setMentorRoleId } from './mentoring.js';
import { petitionFormUrl, reglamentUrl, setPetitionFormUrl, setReglamentUrl } from './grounds.js';
import { openLogs } from './logview.js';

/**
 * /settings — все настройки бота в одном окне, кроме панелей (их размещают /setup, /panels_list, /panel_delete).
 * Оформление как у /faq: разделы переключаются кнопками, внутри — понятный текст и элементы управления.
 */
const LINE = '_'.repeat(22);
const POLL = Math.max(10, Number(process.env.POLL_SECONDS || 30));

const PAGES = [[['main', 'Общее'], ['access', 'Доступ'], ['complaints', 'Жалобы'], ['staff', 'Сотрудники'], ['system', 'Система']], [['hierarchy', 'Иерархия']]];

const V2 = MessageFlags.IsComponentsV2;
/** «Срок закрытия: 72 ч» → «**Срок закрытия:** 72 ч» (короткая подпись без разметки) */
const label = (l) => {
  const m = /^([А-ЯЁA-Z][^:*`<>\n]{1,40}):\s+(.+)$/.exec(l);
  return m ? `**${m[1]}:** ${m[2]}` : l;
};
/**
 * Раздел настроек: сверху «Настройки бота» и название раздела, дальше блоки — строка «**Заголовок**» в body
 * начинает новый блок (## Заголовок), между блоками — разделители. Как карточки на скрине «database.gov».
 */
/** Кнопка справа от блока: в body после «**Заголовок**» — side(кнопка) */
const side = (button) => ({ side: button });
/** Текст, справа от которого кнопка (как тумблер «Автоматика бота»); без кнопки — просто текст */
const withSide = (text, button) => (button
  ? new SectionBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(text)).setButtonAccessory(button)
  : new TextDisplayBuilder().setContent(text));
const addBlock = (c, part) => (part instanceof SectionBuilder ? c.addSectionComponents(part) : c.addTextDisplayComponents(part));

function section(title, subtitle, body, top = null, headBtn = null) {
  const c = new ContainerBuilder().setAccentColor(C.info);
  addBlock(c, withSide(`**⚙️ Настройки бота**\n# ${title}\n-# ${subtitle}`, headBtn));
  if (top) c.addSeparatorComponents(new SeparatorBuilder()).addSectionComponents(top);
  const blocks = [];
  let cur = null;
  for (const line of body) {
    if (line?.side) { if (!cur) { cur = { head: null, lines: [] }; blocks.push(cur); } cur.btn = line.side; continue; }
    const h = /^\*\*([^*]+)\*\*$/.exec(line.trim());
    if (h || line === LINE) { cur = { head: h ? h[1] : null, lines: [] }; blocks.push(cur); continue; }
    if (!cur) { cur = { head: null, lines: [] }; blocks.push(cur); }
    cur.lines.push(line);
  }
  for (const b of blocks) {
    const lines = b.lines.join('\n').trim().split('\n').filter((l, n, all) => l.trim() || all.length > 1);
    if (!b.head && !lines.join('').trim()) continue;
    c.addSeparatorComponents(new SeparatorBuilder());
    addBlock(c, withSide([...(b.head ? [`## ${b.head}`] : []), ...lines.map(label)].join('\n'), b.btn));
  }
  return c;
}
/** Кнопки и списки — внутри той же карточки, под чертой */
const page = (container, rows) => {
  if (rows.length) container.addSeparatorComponents(new SeparatorBuilder());
  for (const r of rows) container.addActionRowComponents(r);
  return { components: [container], flags: V2 };
};

const nav = (page) => PAGES.map((line) => new ActionRowBuilder().addComponents(line.map(([k, label]) =>
  new ButtonBuilder().setCustomId(`set:p:${k}`).setLabel(label)
    .setStyle(k === page ? ButtonStyle.Primary : ButtonStyle.Secondary))));

const row = (...c) => new ActionRowBuilder().addComponents(...c);
const btn = (id, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);

const PERM_EMOJI = {
  full: '👑', setup: '🔧', staff: '👥', monitor: '⏰', approve: '✅', assign: '📝', case_review: '📁', judge: '⚖️',
  prosecutor: '👤', senior: '⭐', case_register: '📂', mentoring: '🎓', ai: '🤖', mentoring_text: '📖',
};
const mentions = (roles, users) => [...roles.map((r) => `<@&${r}>`), ...users.map((u) => `<@${u}>`)].join(' ') || '-# не выдано';
const responsible = () => db.prepare('SELECT user_id FROM deadline_responsible').all().map((r) => r.user_id);
const hasIntent = (client) => client.options.intents.has(GatewayIntentBits.GuildMembers);
const note = (text) => (text ? ['', `> ${text}`] : []);

/* ---------- разделы ---------- */
function mainView(client, msg) {
  const pros = db.prepare('SELECT COUNT(*) n, SUM(senior) s FROM prosecutors').get();
  const vr = conf.vacationRoleId();
  const on = conf.automation();
  // тумблер — справа от описания, в самом верху сводки; на кнопке текущее состояние, нажатие переключает
  const toggle = new SectionBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(on
      ? '## Автоматика бота\nСейчас **включена**\n-# Бот сам назначает жалобы, напоминает о сроках, закрывает покрашенные, передаёт жалобы при отпуске'
      : '## Автоматика бота\nСейчас **выключена**\n-# Бот сам ничего не делает — команды и кнопки работают как обычно'))
    .setButtonAccessory(new ButtonBuilder().setCustomId('set:automation')
      .setLabel(on ? 'Вкл' : 'Выкл').setEmoji(on ? '🟢' : '🔴').setStyle(on ? ButtonStyle.Success : ButtonStyle.Secondary));
  // на главной: «Открыть» справа от блоков «Жалобы», «Сотрудники», «Система»; «Доступ» и «Иерархия» — кнопками внизу
  return page(section('Общее', 'Сводка настроек', [
      '**Жалобы**',
      side(btn('set:p:complaints', 'Открыть')),
      `Назначение: ${autoAssignText()}`,
      `Срок закрытия: ${conf.deadlineHours()} ч от подачи на форуме`,
      '',
      '**Сотрудники**',
      side(btn('set:p:staff', 'Открыть')),
      `Прокуроров в базе: ${pros.n} (старший состав: ${pros.s ?? 0})`,
      `Роль «Отпуск»: ${vr ? `<@&${vr}>` : 'не задана'}`,
      '',
      '**Система**',
      side(btn('set:p:system', 'Открыть')),
      `Команды: ${getSetting('commands_scope') === 'global' ? 'глобальные' : 'на этом сервере'}`,
      `Список участников сервера (Server Members Intent): ${hasIntent(client) ? 'доступен' : 'недоступен'}`,
      ...note(msg),
    ], toggle, btn('set:faq', 'Справка')), [row(btn('set:p:access', 'Доступ'), btn('set:p:hierarchy', 'Иерархия')),
      row(btn('set:auto', 'Автонастройка по ролям', ButtonStyle.Primary))]);
}

function accessView(perm = 'prosecutor', msg = '') {
  // каждое право — своим абзацем: название, ниже роли и люди, между правами пустая строка
  const lines = Object.entries(PERMS).flatMap(([k, [name]], n) => [
    ...(n ? [''] : []),
    `${PERM_EMOJI[k] ?? '•'} ${k === perm ? '› ' : ''}**${name}**`,
    mentions(roleIdsWith(k), userIdsWith(k)),
  ]);
  const roles = roleIdsWith(perm);
  const users = userIdsWith(perm);
  const roleSel = new RoleSelectMenuBuilder().setCustomId(`set:ar:${perm}`).setPlaceholder('Роли с этим правом')
    .setMinValues(0).setMaxValues(25);
  if (roles.length) roleSel.setDefaultRoles(roles.slice(0, 25));
  const userSel = new UserSelectMenuBuilder().setCustomId(`set:au:${perm}`).setPlaceholder('Отдельные пользователи с этим правом')
    .setMinValues(0).setMaxValues(25);
  if (users.length) userSel.setDefaultUsers(users.slice(0, 25));
  return page(section('Доступ', 'Кто что может в боте', [
      ...lines,
      LINE,
      '',
      `**Сейчас настраивается: ${PERMS[perm][0]}**`,
      PERMS[perm][1],
      '',
      '-# Отмеченные роли и люди получают право, снятая отметка его забирает.',
      ...note(msg),
    ]), [
      ...nav('access'),
      row(new StringSelectMenuBuilder().setCustomId('set:perm').setPlaceholder('Право')
        .addOptions(Object.entries(PERMS).map(([k, [n]]) => ({ label: n, value: k, default: k === perm })))),
      row(roleSel),
      row(userSel),
    ]);
}

function complaintsView(msg = '') {
  const resp = responsible();
  const rem = conf.reminderHours();
  const rep = conf.repeatHours();
  const sel = new UserSelectMenuBuilder().setCustomId('set:resp').setPlaceholder('Ответственные за дедлайны')
    .setMinValues(0).setMaxValues(25);
  if (resp.length) sel.setDefaultUsers(resp.slice(0, 25));
  return page(section('Жалобы', 'Назначение и сроки', [
      '**Назначение и сроки**',
      side(btn('set:m:times', 'Изменить')),
      `Назначение: ${autoAssignText()}`,
      `Закрыть жалобу: ${conf.deadlineHours()} ч от подачи на форуме`,
      `Дедлайн ответа: ${rem[0] ?? 24} ч от подачи`,
      `Минимум на ответ после назначения: ${conf.minRespondHours()} ч`,
      `Повтор после просрочки: ${rep > 0 ? `каждые ${rep} ч` : 'нет'}`,
      '',
      '**Ответственные за дедлайны**',
      resp.map((u) => `<@${u}>`).join(' ') || 'не назначены',
      '',
      '**Регламент**',
      side(btn('set:m:reg', 'Изменить')),
      `[Открыть](${reglamentUrl()})`,
      '-# По нему бот ищет возможные основания для отказа (ст. 6) и присылает их карточкой под жалобой.',
      '',
      '**Ходатайства**',
      side(btn('set:m:pform', 'Изменить')),
      `Форма: [Открыть](${petitionFormUrl()})`,
      '-# Ходатайства приходят из того же раздела форума; по форме бот проверяет их и показывает отдельной карточкой.',
      ...note(msg),
    ], null, btn('set:poll', 'Проверить форум сейчас')), [
      ...nav('complaints'),
      row(sel),
    ]);
}

function staffView(msg = '') {
  const vr = conf.vacationRoleId();
  const instr = getSetting('mentor_instruction');
  const pros = db.prepare('SELECT COUNT(*) n, SUM(senior) s FROM prosecutors').get();
  const judges = db.prepare('SELECT COUNT(*) n FROM judges').get().n;
  const roleSel = new RoleSelectMenuBuilder().setCustomId('set:vr').setPlaceholder('Роль «Отпуск»').setMinValues(0).setMaxValues(1);
  if (vr) roleSel.setDefaultRoles(vr);
  const mr = mentorRoleId();
  const mentorSel = new RoleSelectMenuBuilder().setCustomId('set:mrole').setPlaceholder('Роль кураторов').setMinValues(0).setMaxValues(1);
  if (mr) mentorSel.setDefaultRoles(mr);
  return page(section('Сотрудники', 'Отпуска, кураторство и базы сотрудников', [
      '**Роль «Отпуск»**',
      vr ? `<@&${vr}>` : 'не задана',
      '-# Роль бота должна стоять выше неё.',
      '',
      '**Инструкция кураторства**',
      side(btn('set:m:instr', 'Изменить')),
      instr ? `${instr.slice(0, 300)}${instr.length > 300 ? '…' : ''}` : 'не заполнена',
      '',
      '**Роль кураторов**',
      mr ? `<@&${mr}>` : 'не выбрана',
      '-# Её упоминают в новых запросах куратора, и её участники могут сами взять запрос.',
      '',
      '**Ответственные за кураторство**',
      side(btn('set:p:mresp', 'Изменить')),
      mentorResponsible().map((id) => `<@${id}>`).join(' ') || 'не выбраны',
      '-# Их упоминают, когда кураторство закрыто, истёк срок или куратор ушёл в отпуск.',
      '',
      '**Базы**',
      side(btn('set:sync', 'Сверить сейчас')),
      `Прокуроров: ${pros.n} (старший состав: ${pros.s ?? 0}), судей: ${judges}`,
      ...note(msg),
    ]), [
      ...nav('staff'),
      row(roleSel),
      row(mentorSel),
    ]);
}

function mentorRespView(msg = '') {
  const ids = mentorResponsible();
  const sel = new UserSelectMenuBuilder().setCustomId('set:mresp').setPlaceholder('Ответственные за кураторство')
    .setMinValues(0).setMaxValues(25);
  if (ids.length) sel.setDefaultUsers(ids.slice(0, 25));
  return page(section('Ответственные за кураторство', 'Сотрудники', [
      ids.map((id) => `<@${id}>`).join(' ') || 'не выбраны',
      '-# Бот упоминает их на карточке кураторства, когда оно закрыто (завершено, отменено, отказ), истёк срок или куратор ушёл в отпуск.',
      ...note(msg),
    ]), [
      ...nav('staff'),
      row(sel), // назад — вкладка «Сотрудники» вверху (вторая кнопка с тем же set:p:staff Discord не примет)
    ]);
}

function systemView(client, msg = '') {
  const global = getSetting('commands_scope') === 'global';
  const forms = listForms();
  const pg = conf.prosecutionGuildId();
  const pgName = pg ? client.guilds.cache.get(pg)?.name : null;
  return page(section('Система', 'Команды, серверы бота и форум', [
      '**Серверы бота**',
      side(btn('set:m:guild', 'Разрешить сервер')),
      ...storedGuilds().map((id) => `• ${client.guilds.cache.get(id)?.name ?? 'бот ещё не добавлен'} (${id})`),
      '-# С других серверов бот выходит сам.',
      '',
      '**Команды бота**',
      side(btn('set:scope', global ? 'Сделать серверными' : 'Сделать глобальными')),
      global ? 'Глобальные' : 'Серверные',
      '',
      '**Сервер Прокуратуры**',
      side(btn('set:m:pg', 'Изменить')),
      pg ? `${pgName ?? 'бот не состоит на этом сервере'} (${pg})` : 'не задан',
      '',
      '**Форум**',
      `Раздел жалоб: ${FORUM_URL}`,
      `Проверка новых жалоб: каждые ${POLL} с`,
      '',
      '**Журнал**',
      side(btn('set:logs', 'Открыть')),
      'Кто что нажимал и что делал бот — по дням, людям и типам',
      '',
      '**Список участников сервера**',
      hasIntent(client) ? 'Доступен' : 'Недоступен — включите Server Members Intent в Developer Portal',
      '',
      '**Google Формы**',
      ...(forms.length ? forms.map(formLine) : ['не подключены']),
      ...note(msg),
    ]), [
      ...nav('system'),
      ...(storedGuilds().length > 1 ? [row(new StringSelectMenuBuilder().setCustomId('set:gdel').setPlaceholder('Запретить сервер (бот выйдет)')
        .addOptions(storedGuilds().slice(0, 25).map((id) => ({ label: (client.guilds.cache.get(id)?.name ?? id).slice(0, 100), value: id, description: id }))))] : []),
      ...(forms.length ? [row(new StringSelectMenuBuilder().setCustomId('set:fdel').setPlaceholder('Отключить Google Форму')
        .addOptions(forms.slice(0, 25).map((f) => ({ label: f.name.slice(0, 100), value: String(f.id) }))))] : []),
    ]);
}

/* ---------- раздел «Иерархия»: кто рассматривает жалобы на какие должности ---------- */
function hierarchyView(selected = null, msg = '') {
  const all = ranks();
  const nameOf = (id) => all.find((r) => r.id === id)?.name ?? '?';
  const sel = all.find((r) => r.id === selected) ?? null;
  const body = [
    '**Должности (выше — старше)**',
    side(btn('set:h:add', 'Добавить должность', ButtonStyle.Primary)),
    ...all.map((r, k) => `${k + 1}. **${r.name}** → ${targetsOf(r.id).map(nameOf).join(', ') || '—'}`),
    '-# Справа — на кого должность рассматривает жалобы.',
  ];
  if (sel) {
    body.push(`**Должность: ${sel.name}**`, side(btn(`set:h:kw:${sel.id}`, 'Изменить слова')),
      `Слова: ${sel.keywords.join(', ') || '—'}`,
      `Рассматривает жалобы на: ${targetsOf(sel.id).map(nameOf).join(', ') || '—'}`,
      '-# По словам бот узнаёт должность в ролях и в жалобах.');
  } else {
    body.push('-# Выберите должность, чтобы изменить её.');
  }
  body.push(...note(msg));
  const pick = new StringSelectMenuBuilder().setCustomId('set:h:pick').setPlaceholder('Выберите должность')
    .addOptions(all.slice(0, 25).map((r) => ({ label: r.name.slice(0, 100), value: String(r.id), default: r.id === sel?.id })));
  const rows = [...nav('hierarchy')];
  if (all.length) rows.push(row(pick));
  if (sel) {
    const others = all.slice(0, 25); // вместе со своей должностью: прокурор → прокурора
    const targets = new Set(targetsOf(sel.id));
    if (others.length) {
      rows.push(row(new StringSelectMenuBuilder().setCustomId(`set:h:rev:${sel.id}`).setPlaceholder('Рассматривает жалобы на… (отметьте)')
        .setMinValues(0).setMaxValues(others.length)
        .addOptions(others.map((r) => ({ label: `${r.name}${r.id === sel.id ? ' (своя должность)' : ''}`.slice(0, 100), value: String(r.id), default: targets.has(r.id) })))));
    }
    rows.push(row(btn(`set:h:up:${sel.id}`, '↑ Выше'), btn(`set:h:down:${sel.id}`, '↓ Ниже'),
      btn(`set:h:del:${sel.id}`, 'Удалить', ButtonStyle.Danger)));
  }
  rows.push(row(btn('set:h:reset', 'Сбросить к начальной')));
  return page(section('Иерархия', 'Кто рассматривает жалобы на какие должности', body), rows);
}

/** Кнопки, списки и формы раздела «Иерархия» (менять может только «Полный доступ») */
async function handleHierarchy(client, i, sub, id) {
  if (!can(i, 'full')) return i.reply({ content: '⛔ Иерархию меняет только руководство с «Полным доступом».', ...EPH });
  const r = rankById(Number(id));
  const words = (s) => [...new Set(String(s).split(/[,;\n]/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  const done = async (sel, msg) => { await applyHierarchy(client); return i.update(hierarchyView(sel, msg)); };
  if (sub === 'pick') return i.update(hierarchyView(Number(i.values[0])));
  if (sub === 'rev' && r) {
    const names = i.values.map((v) => rankById(Number(v))?.name).filter(Boolean);
    setReviews(r.name, names);
    return done(r.id, `«${r.name}» рассматривает жалобы на: ${names.join(', ') || '— (никого)'}.`);
  }
  if (sub === 'up' || sub === 'down') { if (r) moveRank(r.id, sub); return done(r?.id, r ? `«${r.name}» перемещена ${sub === 'up' ? 'выше' : 'ниже'}.` : ''); }
  if (sub === 'del' && r) { removeRank(r.name); return done(null, `Должность «${r.name}» удалена.`); }
  if (sub === 'reset') { resetHierarchy(); return done(null, 'Иерархия сброшена к начальной.'); }
  if (sub === 'kw' && r) {
    return i.showModal(new ModalBuilder().setCustomId(`set:h:kws:${r.id}`).setTitle(`Слова: ${r.name}`.slice(0, 45)).addComponents(
      input('kw', 'Слова через запятую или с новой строки', r.keywords.join(', '), TextInputStyle.Paragraph, 1000)));
  }
  if (sub === 'kws' && r) {
    const kw = words(i.fields.getTextInputValue('kw'));
    if (!kw.length) return i.reply({ content: '⚠️ Нужно хотя бы одно слово.', ...EPH });
    setKeywordsOf(r.name, kw);
    return done(r.id, `Слова должности «${r.name}» сохранены.`);
  }
  if (sub === 'add') {
    return i.showModal(new ModalBuilder().setCustomId('set:h:adds').setTitle('Новая должность').addComponents(
      input('name', 'Название, например: Старший прокурор', '', TextInputStyle.Short, 60),
      input('kw', 'Слова в ролях и жалобах, через запятую', '', TextInputStyle.Paragraph, 1000)));
  }
  if (sub === 'adds') {
    const name = i.fields.getTextInputValue('name').trim();
    const kw = words(i.fields.getTextInputValue('kw'));
    const res = addRank(name, kw.length ? kw : [name.toLowerCase()]);
    if (res.error) return i.reply({ content: `⚠️ ${res.error}`, ...EPH });
    return done(rankByName(name)?.id, `Должность «${name}» добавлена.`);
  }
  return i.update(hierarchyView(r?.id ?? null, 'Должность не найдена — список обновлён.'));
}

const view = (client, page, msg) => ({
  main: () => mainView(client, msg), access: () => accessView('prosecutor', msg), complaints: () => complaintsView(msg),
  hierarchy: () => hierarchyView(null, msg),
  staff: () => staffView(msg), mresp: () => mentorRespView(msg), system: () => systemView(client, msg),
}[page] ?? (() => mainView(client, msg)))();

/* ---------- формы ---------- */
const input = (id, label, value, style = TextInputStyle.Short, max = 100, required = true) =>
  row((() => {
    const t = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required).setMaxLength(max);
    if (String(value ?? '') !== '') t.setValue(String(value));
    return t;
  })());

const MODALS = {
  times: () => new ModalBuilder().setCustomId('set:s:times').setTitle('Сроки и назначение').addComponents(
    input('auto', 'Назначение, сек (0 — сразу, -1 — вручную)', conf.autoAssignSec(), TextInputStyle.Short, 6),
    input('deadline', 'Срок закрытия жалобы, часов', conf.deadlineHours(), TextInputStyle.Short, 4),
    input('rem', 'Дедлайн ответа, часов от подачи', conf.reminderHours()[0] ?? 24, TextInputStyle.Short, 3),
    input('min', 'Минимум на ответ после назначения, часов', conf.minRespondHours(), TextInputStyle.Short, 3),
    input('rep', 'Повтор после просрочки, часов (0 — нет)', conf.repeatHours(), TextInputStyle.Short, 3)),
  reg: () => new ModalBuilder().setCustomId('set:s:reg').setTitle('Ссылка на Регламент').addComponents(
    input('url', 'Тема Регламента на форуме', reglamentUrl(), TextInputStyle.Short, 300)),
  pform: () => new ModalBuilder().setCustomId('set:s:pform').setTitle('Форма подачи ходатайств').addComponents(
    input('url', 'Тема с формой ходатайства на форуме', petitionFormUrl(), TextInputStyle.Short, 300)),
  instr: () => new ModalBuilder().setCustomId('set:s:instr').setTitle('Инструкция кураторства').addComponents(
    input('text', 'Текст инструкции', getSetting('mentor_instruction') ?? '', TextInputStyle.Paragraph, 4000, false)),
  guild: () => new ModalBuilder().setCustomId('set:s:guild').setTitle('Разрешить сервер').addComponents(
    input('id', 'ID сервера (ПКМ по серверу → Копировать ID)', '', TextInputStyle.Short, 25)),
  pg: () => new ModalBuilder().setCustomId('set:s:pg').setTitle('Сервер Прокуратуры').addComponents(
    input('id', 'ID сервера (пусто — убрать)', conf.prosecutionGuildId() ?? '', TextInputStyle.Short, 25, false)),
};

/** Обработка форм: возвращает [раздел, сообщение] */
function submitModal(i, kind) {
  const v = (id) => i.fields.getTextInputValue(id).trim();
  if (kind === 'times') {
    const auto = Number(v('auto'));
    const deadline = Number(v('deadline'));
    const rep = Number(v('rep'));
    const rem = Number(v('rem'));
    const min = Number(v('min'));
    if (!Number.isInteger(auto) || auto < -1 || auto > 86400) return ['complaints', 'Назначение: целое число секунд, 0 или -1.'];
    if (!Number.isInteger(deadline) || deadline < 1 || deadline > 720) return ['complaints', 'Срок закрытия: от 1 до 720 часов.'];
    if (!Number.isInteger(rep) || rep < 0 || rep > 168) return ['complaints', 'Повтор: от 0 до 168 часов.'];
    if (!Number.isInteger(rem) || rem < 1 || rem >= deadline) return ['complaints', `Дедлайн ответа: от 1 до ${deadline - 1} часов.`];
    setConf('auto_assign_seconds', auto);
    setConf('deadline_hours', deadline);
    if (!Number.isInteger(min) || min < 1 || min > 168) return ['complaints', 'Минимум на ответ: от 1 до 168 часов.'];
    setConf('reminder_hours', rem);
    setConf('min_respond_hours', min);
    setConf('overdue_repeat_hours', rep);
    return ['complaints', 'Сохранено.'];
  }
  if (kind === 'reg') {
    const url = setReglamentUrl(v('url'));
    return ['complaints', url ? 'Ссылка на Регламент сохранена.' : 'Нужна ссылка на тему форума: https://forum.gta5rp.com/threads/…'];
  }
  if (kind === 'pform') {
    const url = setPetitionFormUrl(v('url'));
    return ['complaints', url ? 'Ссылка на форму ходатайств сохранена.' : 'Нужна ссылка на тему форума: https://forum.gta5rp.com/threads/…'];
  }
  if (kind === 'instr') {
    setSetting('mentor_instruction', v('text'));
    return ['staff', 'Инструкция кураторства сохранена.'];
  }
  if (kind === 'guild') {
    const id = v('id');
    if (!/^\d{15,22}$/.test(id)) return ['system', 'ID сервера — число из 17–20 цифр.'];
    allowGuild(id);
    return ['system', `Сервер ${id} разрешён.`];
  }
  if (kind === 'pg') {
    const id = v('id');
    if (id && !/^\d{15,22}$/.test(id)) return ['system', 'ID сервера — число из 17–20 цифр.'];
    setConf('prosecution_guild_id', id || null);
    return ['system', id ? 'Сервер Прокуратуры сохранён.' : 'Сервер Прокуратуры убран.'];
  }
  return ['main', ''];
}

/* ---------- вход и роутер ---------- */
export const settings = (client, i) => i.reply({ ...mainView(client), flags: V2 | MessageFlags.Ephemeral });

export async function handleSettings(client, i) {
  if (!can(i, 'setup')) return i.reply({ content: '⛔ Настройки доступны руководству (право «Настройка панелей»).', ...EPH });
  const [, action, arg, extra] = i.customId.split(':');
  if (action === 'h') return handleHierarchy(client, i, arg, extra);

  if (action === 'p') return i.update(view(client, arg));
  // серверы бота, область команд, сервер Прокуратуры, журнал — только «Полный доступ»
  if (['gdel', 'scope', 'logs'].includes(action) || (['m', 's'].includes(action) && ['guild', 'pg'].includes(arg))) {
    if (!can(i, 'full')) return i.reply({ content: '⛔ Только ГП может это менять.', ...EPH });
  }

  // доступ — только «Полный доступ»
  if (['perm', 'ar', 'au'].includes(action)) {
    if (!can(i, 'full')) return i.reply({ content: '⛔ Права выдаёт только руководство с «Полным доступом».', ...EPH });
    if (action === 'perm') return i.update(accessView(i.values[0]));
    const perm = Object.hasOwn(PERMS, arg) ? arg : 'prosecutor';
    const kind = action === 'ar' ? 'role' : 'user';
    const before = new Set(kind === 'role' ? roleIdsWith(perm) : userIdsWith(perm));
    const after = new Set(i.values);
    if (kind === 'role') setRolesFor(perm, [...after]); // роли по названию: снятие сохраняется как запрет
    else {
      for (const x of before) if (!after.has(x)) db.prepare(`DELETE FROM access WHERE target_id=? AND perm=? AND kind='user'`).run(x, perm);
      for (const x of after) if (!before.has(x)) db.prepare(`INSERT OR IGNORE INTO access(target_id,kind,perm) VALUES(?,'user',?)`).run(x, perm);
    }
    notifyAccessChange();
    const fmt = (x) => (kind === 'role' ? `<@&${x}>` : `<@${x}>`);
    const added = [...after].filter((x) => !before.has(x));
    const removed = [...before].filter((x) => !after.has(x));
    const msg = [added.length && `Добавлено: ${added.map(fmt).join(' ')}`, removed.length && `Убрано: ${removed.map(fmt).join(' ')}`]
      .filter(Boolean).join('. ') || 'Без изменений.';
    return i.update(accessView(perm, msg));
  }

  if (action === 'resp') {
    db.prepare('DELETE FROM deadline_responsible').run();
    for (const u of i.values) db.prepare('INSERT OR IGNORE INTO deadline_responsible(user_id) VALUES(?)').run(u);
    return i.update(complaintsView('Ответственные за дедлайны сохранены.'));
  }
  if (action === 'mresp') {
    setMentorResponsible(i.values);
    return i.update(mentorRespView(i.values.length ? 'Ответственные за кураторство сохранены.' : 'Ответственные за кураторство убраны.'));
  }
  if (action === 'mrole') {
    setMentorRoleId(i.values[0] ?? null);
    return i.update(staffView(i.values[0] ? 'Роль кураторов сохранена.' : 'Роль кураторов убрана.'));
  }
  if (action === 'vr') {
    setConf('vacation_role_id', i.values[0] ?? null);
    return i.update(staffView(i.values[0] ? 'Роль «Отпуск» сохранена.' : 'Роль «Отпуск» убрана.'));
  }
  if (action === 'gdel') {
    const id = i.values[0];
    if (id === i.guildId) return i.reply({ content: '⛔ Нельзя запретить сервер, на котором вы сейчас находитесь.', ...EPH });
    // основной сервер ОГП — первый в списке: права по названиям ролей, иерархия и должности берутся с него
    if (id === mainGuildId()) return i.reply({ content: '⛔ Это основной сервер ОГП — его запретить нельзя.', ...EPH });
    disallowGuild(id);
    const g = client.guilds.cache.get(id);
    if (g) await leaveIfForeign(g);
    return i.update(systemView(client, `Сервер ${g?.name ?? id} запрещён${g ? ', бот вышел с него' : ''}.`));
  }
  if (action === 'fdel') {
    const f = listForms().find((x) => String(x.id) === i.values[0]);
    deleteForm(Number(i.values[0]));
    return i.update(systemView(client, f ? `Форма «${f.name}» отключена.` : 'Форма уже отключена.'));
  }
  if (action === 'poll') {
    await i.deferUpdate();
    const n = await poll(client, FORUM_URL);
    return i.editReply(complaintsView(n ? `Опубликовано новых жалоб: ${n}.` : 'Форум проверен — новых жалоб нет.'));
  }
  if (action === 'sync') {
    await i.deferUpdate();
    const r = await syncPeople(client);
    return i.editReply(staffView(r ? `Базы сверены: прокуроров ${r.prosecutors} (старший состав ${r.seniors}), судей ${r.judges}.`
      : 'Сверить не удалось: недоступен список участников сервера.'));
  }
  if (action === 'faq') return faq(client, i);
  if (action === 'automation') {
    if (!can(i, 'full')) return i.reply({ content: '⛔ Включать и выключать автоматику может руководство с «Полным доступом».', ...EPH });
    const off = conf.automation();
    setSetting('automation_off', off ? '1' : '0');
    // включили снова: повторные напоминания по уже просроченным — по обычному графику с этого момента, а не все разом
    if (!off) db.prepare(`UPDATE complaints SET last_nag_ts=? WHERE status IN ('assigned','accepted') AND notified_close=1`).run(Math.floor(Date.now() / 1000));
    console.log(`Автоматика ${off ? 'ВЫКЛЮЧЕНА' : 'включена'} — ${i.user.id}`);
    return i.update(mainView(client, off ? 'Автоматика выключена.' : 'Автоматика включена.'));
  }
  if (action === 'auto') {
    if (!can(i, 'full')) return i.reply({ content: '⛔ Автонастройку запускает руководство с «Полным доступом».', ...EPH });
    return autosetup(client, i);
  }
  // журнал бота за сегодня — файлом, только «Полный доступ» (в нём действия всех сотрудников)
  // журнал бота — окно с выбором дня, сотрудника и вида событий (src/logview.js), только «Полный доступ»
  if (action === 'logs') return openLogs(client, i);
  if (action === 'scope') {
    await i.deferUpdate();
    setSetting('commands_scope', getSetting('commands_scope') === 'global' ? 'guild' : 'global');
    await registerCommands(client);
    return i.editReply(systemView(client, 'Команды перерегистрированы.'));
  }

  if (action === 'm') {
    if (arg === 'instr' && !can(i, 'mentoring_text') && !can(i, 'full')) {
      return i.reply({ content: '⛔ Инструкцию меняет Генеральный прокурор (право «Текст инструкции кураторства»).', ...EPH });
    }
    return MODALS[arg] ? i.showModal(MODALS[arg]()) : undefined;
  }
  if (action === 's') {
    if (arg === 'instr' && !can(i, 'mentoring_text') && !can(i, 'full')) {
      return i.reply({ content: '⛔ Инструкцию меняет Генеральный прокурор.', ...EPH });
    }
    const [page, msg] = submitModal(i, arg);
    return i.update(view(client, page, msg));
  }
}

