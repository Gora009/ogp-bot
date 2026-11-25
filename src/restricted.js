import { db } from './db.js';
import { ranks } from './hierarchy.js';

/* Кого считать «жалобой на руководство» — теперь решает иерархия (src/hierarchy.js). */
const words = (s) => String(s).toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim().split(' ').filter(Boolean);

/** Слова должностей и подписей в нике, которые не являются именем: «Прокурор», «Пом.», «Att.», «ЗГС ГОС»… */
const TITLE = /^(прокур\S*|пом|помощ\S*|att|attorney|state|курирующ\S*|медиа|босс|начальн\S*|зам|замест\S*|советн\S*|генеральн\S*|первы\S*|старш\S*|младш\S*|згс|гос)$/;

/**
 * Имя персонажа из ника Discord: «Прокурор | Markus Wise» → [markus, wise], «CГП / Kai Pomidor» → [kai, pomidor],
 * «Пом.Прокурора I Garri Awake» → [garri, awake]. Нужно имя и фамилия: ник из одного слова («Начальник», «Ilya»)
 * нельзя искать в тексте — оно находится почти в любой жалобе.
 */
export function nameWords(nick) {
  const tail = String(nick).split(/\s*[|/\\]\s*|\s+I\s+/).pop();
  const kw = new Set(ranks().flatMap((r) => r.keywords.flatMap(words)));
  const w = words(tail).filter((x) => !kw.has(x) && !TITLE.test(x));
  return w.length >= 2 && w.join('').length >= 4 ? w : [];
}

/**
 * Прокуроры из базы, которых называют нарушителями в жалобе: имя и фамилия из ника — целыми словами.
 * Их нельзя назначать на эту жалобу.
 */
export function accusedIds(violator) {
  if (!violator) return [];
  const t = new Set(words(violator));
  return db.prepare('SELECT user_id, name FROM prosecutors').all().filter((p) => {
    const w = nameWords(p.name);
    return w.length > 0 && w.every((x) => t.has(x));
  }).map((p) => p.user_id);
}
