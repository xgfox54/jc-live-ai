import { glossaryCatalog } from './glossary.mjs';
import { matchCommittee } from './committees.mjs';

const terms = [...new Set(glossaryCatalog.packs.flatMap(pack => pack.terms))].filter(term => term.length >= 3)
  .sort((left, right) => right.length - left.length);

export function agendaPrompt(record) {
  if (record.kind !== 'council' || !record.agenda?.trim()) return '';
  const agenda = record.agenda.replace(/\s+/g, '');
  const members = matchCommittee(record).members ?? [];
  const selected = [];
  for (const term of [...members.map(member => member.name), ...terms]) {
    const word = term.replace(/\s+/g, '');
    if (agenda.includes(word) && !selected.some(item => item.replace(/\s+/g, '').includes(word))) selected.push(term);
    if (selected.length === 8) break;
  }
  return selected.join(', ');
}
