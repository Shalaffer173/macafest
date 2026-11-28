// Тип работы по тексту задания: контрольная, самостоятельная, тест, лабораторная, практическая.
// Тот же список (KIND_RULES) продублирован в web/app.js — приложение не может импортировать серверные модули.

export const KINDS = {
  control: 'Контрольна',
  independent: 'Самостійна',
  test: 'Тест',
  lab: 'Лабораторна',
  practical: 'Практична',
};

// Порядок важен: первое совпадение побеждает («контрольний тест» — контрольная).
// Ссылки из текста убираем заранее: адреса Всеосвіти содержат «/test/», а это не всегда тест.
const B = '(^|[^а-яіїєґa-z])'; // граница слова для кириллицы (\b в JS работает только с латиницей)
export const KIND_RULES = [
  ['control', new RegExp(`${B}(контрольн|тематичн[а-яіїєґ]* (оцінюванн|робот))`, 'i')],
  ['independent', new RegExp(`${B}самостійн`, 'i')],
  ['test', new RegExp(`${B}(тест|test)`, 'i')],
  ['lab', new RegExp(`${B}лабораторн`, 'i')],
  ['practical', new RegExp(`${B}практичн`, 'i')],
];

/** Тип работы задания или null. */
export function taskKind(text) {
  const t = String(text ?? '').replace(/https?:\/\/\S+/g, ' ').toLowerCase();
  for (const [kind, re] of KIND_RULES) if (re.test(t)) return kind;
  return null;
}

/** Работы, к которым надо готовиться заранее: о них бот напоминает накануне. */
export const IMPORTANT = new Set(['control', 'independent', 'test']);
