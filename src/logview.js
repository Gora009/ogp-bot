import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, LabelBuilder, MessageFlags, ModalBuilder,
  SeparatorBuilder, StringSelectMenuBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
} from 'discord.js';
import { db } from './db.js';
import { LOG_DIR } from './log.js';
import { can } from './access.js';
import { COLOR, EPH, displayNameOf } from './util.js';

/**
 * Журнал бота в Discord (/logs и /settings → Журнал): день, сотрудник, вид событий, поиск, листание, выгрузка файлом.
 * Строки журнала (data/logs, см. src/log.js) переводятся на человеческий язык: «кнопка c:acc:3429033» →
 * «✅ принял жалобу №653». Только «Полный доступ»: в журнале действия всех сотрудников.
 */
const PAGE = 12;

/* ---------- чтение файлов ---------- */
/** Дни, за которые есть журнал (новые первыми): «2026-11-26» */
function days() {
  try {
    return [...new Set(fs.readdirSync(LOG_DIR).map((f) => /^bot-(\d{4}-\d{2}-\d{2})\.log(\.gz)?$/.exec(f)?.[1]).filter(Boolean))]
      .sort().reverse();
  } catch { return []; }
}
function readDay(day) {
  const base = path.join(LOG_DIR, `bot-${day}.log`);
  try {
    if (fs.existsSync(base)) return fs.readFileSync(base, 'utf8');
    if (fs.existsSync(`${base}.gz`)) return zlib.gunzipSync(fs.readFileSync(`${base}.gz`)).toString('utf8');
  } catch { /* файл занят или повреждён */ }
  return '';
}
// разобранный день держим в памяти: листание не перечитывает файл (сегодняшний — не дольше 20 с)
const cache = new Map();
function entriesOf(day) {
  const hit = cache.get(day);
  const today = day === days()[0];
  if (hit && (!today || Date.now() - hit.at < 20_000)) return hit.list;
  const list = readDay(day).split('\n').filter(Boolean).map(parse).filter(Boolean).reverse(); // новые сверху
  cache.set(day, { at: Date.now(), list });
  if (cache.size > 4) cache.delete(cache.keys().next().value);
  return list;
}

/* ---------- разбор строки ---------- */
const nameOf = (id) => displayNameOf(id) ?? null;
const complaintNo = (tid) => db.prepare('SELECT number FROM complaints WHERE thread_id=?').get(Number(tid))?.number;
const caseNo = (uin) => db.prepare('SELECT number FROM cases WHERE uin=?').get(uin)?.number;
const NC = (tid) => `№${complaintNo(tid) ?? '?'}`;
const feedbackStatus = { accepted: 'Принято', done: 'Сделано', rejected: 'Отклонено' };
const caseDecision = { approved: 'одобрено', approve: 'одобрено', rework: 'на доработку', rejected: 'отклонено', reject: 'отклонено' };

/**
 * Что означает нажатие: [категория, текст, подробность (nav — просмотр/листание, по умолчанию скрыто)].
 * Ключ — «префикс:действие» из customId. a — части после действия, v — выбранные значения списка.
 */
const ACT = {
  // жалобы
  'c:acc': (a) => ['c', `✅ принял жалобу ${NC(a[0])}`],
  'c:sel': (a, v) => ['c', `📋 назначил жалобу ${NC(a[0])} → ${v[0] === 'auto' ? 'автоматически' : who(v[0])}`],
  'c:auto': (a) => ['c', `🎲 «Авто» по жалобе ${NC(a[0])}`],
  'c:re': (a) => ['c', `🔄 открыл переназначение жалобы ${NC(a[0])}`, true],
  'c:rs': (a, v) => ['c', `🔄 переназначил жалобу ${NC(a[0])} → ${v[0] === 'auto' ? 'автоматически' : who(v[0])}`],
  'c:rx': (a) => ['c', `↩️ отменил переназначение жалобы ${NC(a[0])}`, true],
  'c:cl': (a) => ['c', `📝 открыл закрытие жалобы ${NC(a[0])}`, true],
  'c:cm': (a) => ['c', `📝 закрыл жалобу ${NC(a[0])}`],
  'c:inf': (a) => ['c', `ℹ️ открыл «Инфо» жалобы ${NC(a[0])}`, true],
  'c:det': (a) => ['c', `📄 краткое содержание жалобы ${NC(a[0])}`, true],
  'c:xr': (a) => ['c', `⏰ открыл продление срока ответа ${NC(a[0])}`, true],
  'c:xc': (a) => ['c', `⏰ открыл продление срока закрытия ${NC(a[0])}`, true],
  'c:xm': (a) => ['c', `⏰ продлил срок ${a[1] === 'xr' ? 'ответа' : 'закрытия'} жалобы ${NC(a[0])}`],
  'c:pg': (a) => ['c', `листает список прокуроров ${NC(a[0])}`, true],
  'c:rp': (a) => ['c', `листает список прокуроров ${NC(a[0])}`, true],
  'c:ref': (a) => ['c', `обновил список прокуроров ${NC(a[0])}`, true],
  // отпуска и увольнения
  'vac:new': () => ['v', '🏖️ открыл заявку на отпуск', true],
  'vac:subm': () => ['v', '🏖️ подал заявку на отпуск'],
  'vac:mine': () => ['v', '📋 открыл «Мои отпуска»', true],
  'vac:ok': (a) => ['v', `✅ одобрил отпуск №${a[0]}${vacOf(a[0])}`],
  'vac:okc': (a) => ['v', `✅ одобрил отпуск №${a[0]}${vacOf(a[0])}`],
  'vac:okx': (a) => ['v', `↩️ не стал одобрять отпуск №${a[0]}`, true],
  'vac:no': (a) => ['v', `❌ открыл отказ по отпуску №${a[0]}`, true],
  'vac:nm': (a) => ['v', `❌ отклонил отпуск №${a[0]}${vacOf(a[0])}`],
  'vac:cx': (a) => ['v', `🚫 отменил отпуск №${a[0]}${vacOf(a[0])}`],
  'vac:mcx': (a, v) => ['v', `🚫 отменил свой отпуск №${a[0] ?? v[0]}`],
  'res:new': () => ['v', '📄 открыл заявление на увольнение', true],
  'res:subm': () => ['v', '📄 подал заявление на увольнение'],
  'res:ok': (a) => ['v', `✅ одобрил увольнение №${a[0]}${resOf(a[0])}`],
  'res:okc': (a) => ['v', `✅ одобрил увольнение №${a[0]}${resOf(a[0])}`],
  'res:okx': (a) => ['v', `↩️ не стал одобрять увольнение №${a[0]}`, true],
  'res:no': (a) => ['v', `❌ открыл отказ по увольнению №${a[0]}`, true],
  'res:nm': (a) => ['v', `❌ отклонил увольнение №${a[0]}${resOf(a[0])}`],
  // кураторство
  'mnt:add': () => ['m', '🎓 открыл назначение кураторства', true],
  'mnt:addm': () => ['m', '🎓 назначил кураторство'],
  'mnt:fin': (a) => ['m', `🏁 открыл завершение кураторства №${a[0]}`, true],
  'mnt:finm': (a) => ['m', `🏁 завершил кураторство №${a[0]}`],
  'mnt:no': (a) => ['m', `🚫 открыл отказ от кураторства №${a[0]}`, true],
  'mnt:nom': (a) => ['m', `🚫 отказался от кураторства №${a[0]}`],
  'mnt:cx': (a) => ['m', `🗑️ открыл отмену кураторства №${a[0]}`, true],
  'mnt:cxm': (a) => ['m', `🗑️ отменил кураторство №${a[0]}`],
  'mnt:exte': (a) => ['m', `⏰ открыл продление кураторства №${a[0]}`, true],
  'mnt:extm': (a) => ['m', `⏰ продлил кураторство №${a[0]}`],
  'mnt:re': (a) => ['m', `🔄 открыл передачу кураторства №${a[0]}`, true],
  'mnt:rem': (a) => ['m', `🔄 передал кураторство №${a[0]}`],
  'mnt:mg': (a) => ['m', `⚙️ открыл управление кураторством №${a[0]}`, true],
  'mnt:pick': (a, v) => ['m', `⚙️ выбрал кураторство №${v[0] ?? a[0]} в «Управлении»`, true],
  'mnt:inf': (a) => ['m', `ℹ️ открыл «Инфо» кураторства №${a[0]}`, true],
  'mnt:req': () => ['m', '🙋 открыл запрос куратора', true],
  'mnt:reqm': () => ['m', '🙋 запросил куратора'],
  'mnt:rqt': (a) => ['m', `✋ стал куратором по запросу №${a[0]}`],
  'mnt:rqa': (a) => ['m', `🎓 открыл назначение по запросу №${a[0]}`, true],
  'mnt:rqx': (a) => ['m', `❌ открыл отказ по запросу №${a[0]}`, true],
  'mnt:rqxm': (a) => ['m', `❌ отклонил запрос куратора №${a[0]}`],
  'mnt:readd': () => ['m', '➕ «Назначить заново» кураторство', true],
  'mnt:instr': () => ['m', '📖 открыл инструкцию куратора', true],
  'mnt:instedit': () => ['m', '✏️ открыл правку инструкции', true],
  'mnt:instm': () => ['m', '✏️ изменил инструкцию куратора'],
  'mnt:mine': () => ['m', '📋 открыл «Мои кураторства»', true],
  'mnt:active': () => ['m', '📋 открыл активные кураторства', true],
  'mnt:actp': () => ['m', 'листает активные кураторства', true],
  // дела
  'case:regnew': () => ['d', '📝 открыл регистрацию дела', true],
  'case:regm': () => ['d', '📝 зарегистрировал уголовное дело'],
  'case:req': () => ['d', '🔍 открыл запрос дела', true],
  'case:reqm': () => ['d', '🔍 запросил доступ к делу'],
  'case:ra': (a) => ['d', `✅ одобрил доступ к делу (запрос №${a[0]})`],
  'case:rd': (a) => ['d', `❌ отклонил доступ к делу (запрос №${a[0]})`],
  'case:dec': (a, v) => ['d', `⚖️ решение по делу ${caseNo(a[0]) ?? a[0]}: ${caseDecision[v[0]] ?? v[0]}`],
  'case:apa': (a, v) => ['d', `⚖️ действие по делу ${caseNo(a[0]) ?? a[0]}: ${v[0]}`],
  'case:apf': (a) => ['d', `💵 назначил штраф по делу ${caseNo(a[0]) ?? a[0]}`],
  'case:apx': () => ['d', '↩️ назад', true],
  'case:hist': () => ['d', 'листает историю дела', true],
  // прочее
  'fb:new': () => ['o', '📮 открыл форму предложения', true],
  'fb:sub': () => ['o', '📮 отправил предложение / ошибку'],
  'fb:st': (a) => ['o', `🏷️ поставил статус «${feedbackStatus[a[0]] ?? a[0]}» предложению`],
  'form:add': () => ['o', '📋 открыл подключение Google Формы', true],
  'form:addm': () => ['o', '📋 подключил Google Форму'],
  'auto:ok': () => ['o', '⚙️ применил автонастройку ролей'],
  'auto:no': () => ['o', '↩️ закрыл автонастройку', true],
  'auto:undo': () => ['o', '↩️ отменил последнюю автонастройку ролей'],
  'auto:pick': () => ['o', 'выбирает роль в автонастройке', true],
  'auto:as': () => ['o', 'выбрал должность роли в автонастройке', true],
  'rep:go': () => ['o', '🛠️ запустил починку сервера'],
  'rep:no': () => ['o', 'закрыл починку сервера', true],
  'rep:parts': () => ['o', 'выбирает, что чинить', true],
};
const SETTINGS = {
  automation: 'автоматика вкл/выкл', ar: 'роли права', au: 'пользователей права', h: 'иерархию', vr: 'роль «Отпуск»', mrole: 'роль кураторов', resp: 'ответственных за сроки',
  mresp: 'ответственных за кураторство', s: 'значение', gdel: 'список серверов', fdel: 'Google Формы', scope: 'область команд', sync: 'сверку баз',
};
const SETTINGS_NAV = new Set(['p', 'm', 'perm', 'faq', 'logs', 'auto']);

const who = (id) => (id ? nameOf(id) ?? `ID ${id}` : '?');
const vacOf = (id) => { const u = db.prepare('SELECT user_id FROM vacations WHERE id=?').get(Number(id))?.user_id; return u ? ` (${who(u)})` : ''; };
const resOf = (id) => { const u = db.prepare('SELECT user_id FROM resignations WHERE id=?').get(Number(id))?.user_id; return u ? ` (${who(u)})` : ''; };

/** Действие человека: «ОГП | Gora (1012…) → кнопка c:acc:3429033» */
function parseAct(text) {
  const m = /^(.*?) \| (.*) \((\d{5,})\) → (кнопка|список|форма) (\S+)(?: = (.*))?$/.exec(text)
    ?? /^(.*?) \| (.*) \((\d{5,})\) → (\/)(.*)$/.exec(text);
  if (!m) return null;
  const [, , name, uid, kind, rest, vals] = m;
  if (kind === '/') return { cat: 'cmd', uid, name, text: `⌨️ /${rest}` };
  const [prefix, action, ...args] = rest.split(':');
  if (prefix === 'lg') return { skip: true }; // сам журнал в журнале не показываем
  if (prefix === 'cab') return { cat: 'o', uid, name, text: '👤 открыл кабинет', nav: true };
  if (prefix === 'faq') return { cat: 'o', uid, name, text: '❓ открыл справку', nav: true };
  if (prefix === 'set') {
    return SETTINGS_NAV.has(action)
      ? { cat: 'o', uid, name, text: '⚙️ открыл /settings', nav: true }
      : { cat: 'o', uid, name, text: `⚙️ изменил настройки: ${SETTINGS[action] ?? action}` };
  }
  const fn = ACT[`${prefix}:${action}`];
  let r = null;
  try { r = fn?.(args, (vals ?? '').split(',').filter(Boolean)); } catch { /* база без записи — покажем как есть */ }
  return { cat: r?.[0] ?? 'o', uid, name, text: r?.[1] ?? `${kind} ${rest}`, nav: !!r?.[2] };
}

/** Сообщение самого бота: категория по смыслу, ID сотрудников — именами */
const SYS = [
  [/ЛС |напоминани|Просроч|Закрытые ЛС/i, 'dm'],
  [/отпуск|увольн/i, 'v'],
  [/куратор/i, 'm'],
  [/жалоб|Жалоба|тема \d+|форум/i, 'c'],
  [/дело|дела |УИН/i, 'd'],
];
function parseSys(level, text) {
  const ids = [...text.matchAll(/\b(\d{17,20})\b/g)].map((x) => x[1]);
  const human = text.replace(/\b(\d{17,20})\b/g, (id) => nameOf(id) ?? id).replace(/ ⏎ /g, ' ');
  const cat = level === 'ERROR' || level === 'WARN' ? 'err' : SYS.find(([re]) => re.test(text))?.[1] ?? 'sys';
  // без значков: ошибка и предупреждение — словом
  const tag = level === 'ERROR' ? 'Ошибка: ' : level === 'WARN' ? 'Предупреждение: ' : '';
  return { cat, ids, text: `${tag}${human}`, bot: true };
}

function parse(line) {
  const m = /^(\d\d:\d\d):\d\d (INFO|WARN|ERROR|ACT)\s+(.*)$/.exec(line);
  if (!m) return null;
  const [, time, level, text] = m;
  if (level === 'ACT') {
    const a = parseAct(text);
    if (!a) return { time, cat: 'o', text, raw: line };
    if (a.skip) return null;
    return { time, ...a, raw: line };
  }
  if (/ExperimentalWarning|trace-warnings|^\s*at /.test(text)) return null;
  return { time, ...parseSys(level, text), raw: line };
}

/* ---------- фильтры ---------- */
const TYPES = {
  a: ['Все события', () => true],
  p: ['Действия сотрудников', (e) => !e.bot && !e.nav],
  f: ['Все нажатия (с просмотрами)', (e) => !e.bot],
  c: ['Жалобы', (e) => e.cat === 'c'],
  v: ['Отпуска и увольнения', (e) => e.cat === 'v'],
  m: ['Кураторство', (e) => e.cat === 'm'],
  d: ['Дела', (e) => e.cat === 'd'],
  k: ['Команды', (e) => e.cat === 'cmd'],
  n: ['ЛС и напоминания', (e) => e.cat === 'dm'],
  e: ['Ошибки и предупреждения', (e) => e.cat === 'err'],
  s: ['Работа бота', (e) => e.bot && e.cat === 'sys'],
};
/** В «Все события» просмотры (листание, «Инфо») не показываем — они есть в «Все нажатия» */
function select(st) {
  const [, fn] = TYPES[st.type] ?? TYPES.a;
  const q = st.q?.toLowerCase();
  return entriesOf(st.day).filter((e) => fn(e) && (st.type === 'f' || !e.nav)
    && (!st.user || e.uid === st.user || e.ids?.includes(st.user))
    && (!q || `${e.name ?? ''} ${e.text} ${e.raw}`.toLowerCase().includes(q)));
}

/* ---------- окно ---------- */
// состояние — в customId: lg:<действие>:<день ГГГГММДД>:<вид>:<сотрудник|0>:<страница>:<поиск>
const pack = (st) => `${st.day.replace(/-/g, '')}:${st.type}:${st.user ?? 0}:${st.page}:${(st.q ?? '').replace(/:/g, ' ').slice(0, 40)}`;
function unpack(parts) {
  const [d, type, user, page, ...q] = parts;
  return {
    day: d && /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : days()[0],
    type: TYPES[type] ? type : 'p', user: user && user !== '0' ? user : null, page: Number(page) || 0, q: q.join(':') || null,
  };
}
const ru = (day) => day.split('-').reverse().join('.');
// в окне — без значков в начале действия («✅ принял жалобу» → «принял жалобу»)
const plain = (t) => t.replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, '');
const line = (e) => (e.bot ? `\`${e.time}\` ${e.text}` : `\`${e.time}\` **${e.name}** — ${plain(e.text)}`).slice(0, 300);

function view(st, note = '') {
  const list = select(st);
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  st.page = Math.min(Math.max(st.page, 0), pages - 1);
  const slice = list.slice(st.page * PAGE, (st.page + 1) * PAGE);
  const filters = [TYPES[st.type][0], st.user && `сотрудник: ${who(st.user)}`, st.q && `поиск: «${st.q}»`].filter(Boolean).join(' · ');
  const c = new ContainerBuilder().setAccentColor(COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## Журнал за ${ru(st.day)}\n-# ${filters} · записей: ${list.length}`))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      (slice.length ? slice.map(line).join('\n') : '_Ничего не найдено. Поменяйте день, вид событий или сотрудника._').slice(0, 3800)));
  if (note) c.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${note}`));
  const all = days();
  const dayOpts = (all.includes(st.day) ? all : [st.day, ...all]).slice(0, 25)
    .map((d, k) => ({ label: `${ru(d)}${k === 0 && d === all[0] ? ' — сегодня' : ''}`, value: d.replace(/-/g, ''), default: d === st.day }));
  const userSel = new UserSelectMenuBuilder().setCustomId(`lg:u:${pack(st)}`).setPlaceholder('Сотрудник: все').setMinValues(0).setMaxValues(1);
  if (st.user) userSel.setDefaultUsers(st.user);
  c.addActionRowComponents(
    new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`lg:d:${pack(st)}`).setPlaceholder('День').addOptions(dayOpts)),
    new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`lg:t:${pack(st)}`).setPlaceholder('Вид событий')
      .addOptions(Object.entries(TYPES).map(([k, [label]]) => ({ label, value: k, default: k === st.type })))),
    new ActionRowBuilder().addComponents(userSel),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`lg:pg:${pack({ ...st, page: st.page - 1 })}`).setLabel('◀').setStyle(ButtonStyle.Secondary).setDisabled(st.page <= 0),
      new ButtonBuilder().setCustomId(`lg:n:${pack(st)}`).setLabel(`${st.page + 1} / ${pages}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
      new ButtonBuilder().setCustomId(`lg:pg:${pack({ ...st, page: st.page + 1 })}`).setLabel('▶').setStyle(ButtonStyle.Secondary).setDisabled(st.page >= pages - 1),
      new ButtonBuilder().setCustomId(`lg:q:${pack(st)}`).setLabel('Поиск').setEmoji('🔎').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`lg:f:${pack(st)}`).setLabel('Файлом').setEmoji('📄').setStyle(ButtonStyle.Secondary)),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`lg:r:${pack(st)}`).setLabel('Обновить').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`lg:x:${pack({ day: all[0] ?? st.day, type: 'p', user: null, page: 0, q: null })}`)
        .setLabel('Сбросить фильтры').setStyle(ButtonStyle.Secondary)));
  return { components: [c], flags: MessageFlags.IsComponentsV2, __noLogo: true };
}

const deny = (i) => i.reply({ content: '⛔ Журнал доступен только с «Полным доступом».', ...EPH });

/** /logs [date] [user] и кнопка «Журнал» в /settings */
export async function openLogs(client, i, { day = null, user = null } = {}) {
  if (!can(i, 'full')) return deny(i);
  if (!days().length) return i.reply({ content: 'Журнал пока пуст.', ...EPH });
  const st = { day: day ?? days()[0], type: 'p', user, page: 0, q: null };
  return i.reply({ ...view(st), flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
}

/** /logs: дата «26.11», «26.11.2026», «вчера», «сегодня» */
export function parseDay(text) {
  if (!text) return null;
  const t = text.trim().toLowerCase();
  const msk = (shift) => new Date(Date.now() + 3 * 3600_000 - shift * 86400_000).toISOString().slice(0, 10);
  if (t === 'сегодня') return msk(0);
  if (t === 'вчера') return msk(1);
  const m = /^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?$/.exec(t);
  if (!m) return null;
  const y = m[3] ? (m[3].length === 2 ? `20${m[3]}` : m[3]) : msk(0).slice(0, 4);
  return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

export async function handleLogs(client, i) {
  if (!can(i, 'full')) return deny(i);
  const [, action, ...rest] = i.customId.split(':');
  const st = unpack(rest);
  if (action === 'd') { st.day = unpack([i.values[0]]).day; st.page = 0; }
  if (action === 't') { st.type = i.values[0]; st.page = 0; }
  if (action === 'u') { st.user = i.values[0] ?? null; st.page = 0; }
  if (action === 'q') {
    return i.showModal(new ModalBuilder().setCustomId(`lg:qm:${pack(st)}`).setTitle('Поиск в журнале').addLabelComponents(
      new LabelBuilder().setLabel('Что искать').setDescription('Номер жалобы, имя, слово. Пусто — сбросить поиск.')
        .setTextInputComponent(new TextInputBuilder().setCustomId('q').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(40)
          .setValue(st.q ?? ''))));
  }
  if (action === 'qm') { st.q = i.fields.getTextInputValue('q').trim().replace(/^№/, '') || null; st.page = 0; }
  if (action === 'f') {
    const list = select(st);
    // файлом — строки журнала в том виде, как они записаны на сервере (как раньше), только отобранные фильтрами
    const body = list.slice().reverse().map((e) => e.raw).join('\n');
    return i.reply({
      // Discord показывает у файла только первые строки — пишем, сколько всего и за какое время, чтобы было видно, что выгружено всё
      content: `Журнал за ${ru(st.day)} · ${TYPES[st.type][0]}${st.user ? ` · ${who(st.user)}` : ''}${st.q ? ` · «${st.q}»` : ''} — ` +
        `записей: ${list.length}${list.length ? `, с ${list.at(-1).time} до ${list[0].time}` : ''}\n` +
        '-# В предпросмотре видно только начало — нажмите на файл, чтобы открыть целиком.',
      files: [new AttachmentBuilder(Buffer.from(body || 'Пусто', 'utf8'), { name: `bot-${st.day}.log` })], ...EPH,
    });
  }
  return i.update(view(st));
}
