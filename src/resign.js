import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { db } from './db.js';
import { onWorkChange } from './events.js';
import { can, isLeader, roleIdsWith } from './access.js';
import { destinations, editAll, pingIn, sendAll } from './mirror.js';
import { C, EPH, isProsecutor, nowTs, safeText, sendDM, stamp } from './util.js';
import { handOverOnResign, workBlock, workLines } from './workload.js';

const getRes = (id) => db.prepare('SELECT * FROM resignations WHERE id=?').get(id);

const reasonModal = (customId, title, label, placeholder) =>
  new ModalBuilder().setCustomId(customId).setTitle(title).addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('reason').setLabel(label).setPlaceholder(placeholder)
        .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(500)));

const requestEmbed = (r) =>
  new EmbedBuilder().setColor(C.brand).setTitle('📄 Заявление на увольнение')
    .setDescription(`**Сотрудник:** <@${r.user_id}>\n**Причина:** ${safeText(r.reason)}` + workBlock(r.user_id))
    .setFooter({ text: stamp(r.created_ts) });

/** Как в оригинале: одобрено — причина увольнения; отклонено — только причина отказа */
const decidedEmbed = (r) => {
  const ok = r.status === 'approved';
  return new EmbedBuilder().setColor(ok ? C.success : C.danger)
    .setTitle(ok ? '✅ Заявление одобрено' : '❌ Заявление отклонено')
    .setDescription(ok
      ? `**Сотрудник:** <@${r.user_id}>\n**Причина:** ${safeText(r.reason)}\n\n**Одобрил:** <@${r.decided_by}>` +
        (r.handover ? `\n\n**Передано:**\n${r.handover}` : '')
      : `**Сотрудник:** <@${r.user_id}>\n\n**Отклонил:** <@${r.decided_by}>\n**Причина:** ${safeText(r.reject_reason)}`)
    .setFooter({ text: stamp(r.decided_ts) });
};

async function submit(client, i) {
  if (!isProsecutor(i.user.id)) return i.reply({ content: 'Вы не зарегистрированы как прокурор.', ...EPH });
  if (db.prepare(`SELECT 1 FROM resignations WHERE user_id=? AND status='pending'`).get(i.user.id)) {
    return i.reply({ content: 'Ваше заявление уже на рассмотрении.', ...EPH });
  }
  const chIds = destinations('requests', 'vacations');
  if (!chIds.length) return i.reply({ content: 'Панель увольнений не настроена: /setup panel:Отпуска и увольнения.', ...EPH });
  // без ответа «Заявление отправлено»: форма просто закрывается, заявление появляется в канале
  await (i.isFromMessage() ? i.deferUpdate() : i.deferReply(EPH));
  const r = db.prepare('INSERT INTO resignations(user_id,reason,created_ts) VALUES(?,?,?)')
    .run(i.user.id, i.fields.getTextInputValue('reason').trim(), nowTs());
  const row = getRes(Number(r.lastInsertRowid));
  await sendAll(client, chIds, (ch) => ({
    content: pingIn(ch, roleIdsWith('approve')) || undefined,
    embeds: [requestEmbed(row)],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`res:ok:${row.id}`).setLabel('Одобрить').setEmoji('✅').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`res:no:${row.id}`).setLabel('Отклонить').setEmoji('❌').setStyle(ButtonStyle.Danger))],
  }), { kind: 'res', ref: row.id });
  if (!i.isFromMessage()) await i.deleteReply().catch(() => {});
}

export async function handleResign(client, i) {
  const [, action, id] = i.customId.split(':');
  if (action === 'new') {
    return i.showModal(reasonModal('res:subm', 'Заявление на увольнение', 'Причина увольнения', 'Укажите причину увольнения...'));
  }
  if (action === 'subm') return submit(client, i);

  if (!isLeader(i)) return i.reply({ content: '⛔ Решение принимает руководство.', ...EPH });
  const r = getRes(Number(id));
  if (!r || r.status !== 'pending') return i.update({ components: [] });
  if (r.user_id === i.user.id && !can(i, 'full')) return i.reply({ content: '⛔ Своё заявление нельзя рассмотреть самому.', ...EPH });

  // у сотрудника есть работа — сначала окно с ней: что будет передано и что останется
  if (action === 'ok' && workLines(r.user_id).length) {
    return i.reply({
      embeds: [new EmbedBuilder().setColor(C.warn).setTitle('⚠️ У сотрудника есть работа')
        .setDescription(`**Сотрудник:** <@${r.user_id}>` + workBlock(r.user_id) +
          '\n\nПосле одобрения жалобы сразу перейдут другим прокурорам, кураторство, где он куратор, будет ждать нового куратора.')],
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`res:okc:${r.id}`).setLabel('Одобрить').setEmoji('✅').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`res:okx:${r.id}`).setLabel('Отмена').setStyle(ButtonStyle.Secondary))],
      ...EPH,
    });
  }
  if (action === 'okx') return i.update({ content: 'Заявление пока не рассмотрено.', embeds: [], components: [] });
  if (action === 'ok' || action === 'okc') {
    const onCard = action === 'ok';
    db.prepare(`UPDATE resignations SET status='approved', decided_by=?, decided_ts=? WHERE id=?`).run(i.user.id, nowTs(), r.id);
    await (onCard ? i.deferUpdate() : i.update({ content: `✅ Увольнение <@${r.user_id}> одобрено.`, embeds: [], components: [] }));
    // работа — другим (до удаления из базы прокуроров: передача смотрит на его должность и жалобы)
    const handover = await handOverOnResign(client, r.user_id, i.user.id).catch((e) => { console.error(`увольнение ${r.user_id}: ${e.message}`); return ''; });
    if (handover) db.prepare('UPDATE resignations SET handover=? WHERE id=?').run(handover, r.id);
    // уволенный больше не попадает в списки назначения; открытые отпуска закрываем
    db.prepare('DELETE FROM prosecutors WHERE user_id=?').run(r.user_id);
    db.prepare(`UPDATE vacations SET status='cancelled' WHERE user_id=? AND status IN ('approved','pending')`).run(r.user_id);
    const done = { content: '', embeds: [decidedEmbed(getRes(r.id))], components: [] };
    if (onCard) await i.editReply(done);
    await editAll(client, 'res', r.id, done, onCard ? i.message.id : null);
    await sendDM(client, r.user_id, { content: 'Ваше заявление на увольнение одобрено ✅' });
    return;
  }
  if (action === 'no') {
    return i.showModal(reasonModal(`res:nm:${r.id}`, 'Причина отказа', 'Причина отказа', 'Укажите причину отказа...'));
  }
  if (action === 'nm') {
    const reason = i.fields.getTextInputValue('reason').trim();
    db.prepare(`UPDATE resignations SET status='rejected', decided_by=?, decided_ts=?, reject_reason=? WHERE id=?`)
      .run(i.user.id, nowTs(), reason, r.id);
    const payload = { content: '', embeds: [decidedEmbed(getRes(r.id))], components: [] };
    await (i.isFromMessage() ? i.update(payload) : i.reply({ ...payload, ...EPH }));
    await editAll(client, 'res', r.id, payload, i.message?.id);
    await sendDM(client, r.user_id, { content: `Ваше заявление на увольнение отклонено ❌\nПричина: ${reason}` });
    return;
  }
}

/** «Текущая работа» на заявлениях, которые ждут решения, — обновляется в момент изменения (src/events.js) */
const shownWork = new Map();
export async function refreshPendingWork(client, userIds = null) {
  for (const r of db.prepare(`SELECT * FROM resignations WHERE status='pending'`).all()) {
    if (userIds && !userIds.includes(r.user_id)) continue;
    const block = workBlock(r.user_id);
    if (shownWork.get(r.id) === block) continue;
    shownWork.set(r.id, block);
    await editAll(client, 'res', r.id, { embeds: [requestEmbed(r)] });
  }
}
onWorkChange(refreshPendingWork);
