import { createHash } from 'node:crypto';

// Key of a named person in the post-meeting speaker review. Rule evidence, voice profiles, administrator names and talking
// faces all give a name this key, so one person is one participant of the minutes and the key carries the speaker number
// the minutes read from it (src/minutes.mjs). The public data check accepts only keys of this form (web/lib/model.mjs).
export const personKey = name => 'person-' + createHash('sha256').update(JSON.stringify(name)).digest('hex').slice(0, 24) + ':1';
