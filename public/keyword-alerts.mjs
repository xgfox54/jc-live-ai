// Keyword alerts of one broadcast panel (2026-12-25). Each panel on the viewer page keeps its own keywords for its channel,
// marks the AI-corrected sentences of its transcript that contain them, and alerts inside the panel only for AI-corrected
// sentences of that broadcast received after the panel opened. Before 2026-12-25 one list in the page header checked the
// sentences of every channel and showed the alerts in a corner of the page. Settings stay in this browser (localStorage).
export const KEYWORD_LIMIT = 20;
const KEYWORD_LENGTH = 40;
const STORAGE_KEY = 'jc-keyword-alerts';
const normalizeKeyword = value => String(value).normalize('NFC').toLocaleLowerCase('ko-KR').replace(/\s+/g, '');

export function parseKeywords(input) {
  const seen = new Set(); const keywords = [];
  for (const part of String(input).split(/[,\n]/)) {
    const keyword = part.trim(); if (!keyword) continue;
    if (keyword.length > KEYWORD_LENGTH) return { error: '키워드는 각각 ' + KEYWORD_LENGTH + '자 이내로 입력해 주세요.' };
    const key = normalizeKeyword(keyword);
    if ([...key].length < 2) return { error: '키워드는 띄어쓰기를 빼고 2자 이상 입력해 주세요.' };
    if (seen.has(key)) continue;
    seen.add(key); keywords.push(keyword);
  }
  if (keywords.length > KEYWORD_LIMIT) return { error: '키워드는 ' + KEYWORD_LIMIT + '개까지 입력할 수 있습니다.' };
  return { keywords };
}

// Spacing differences such as 제2 공항 and 제2공항 still match.
export function matchKeywords(text, keywords) {
  const body = normalizeKeyword(text ?? '');
  return keywords.filter(keyword => body.includes(normalizeKeyword(keyword)));
}

// Stored value: { version: 2, channels: { <stream_id>: { keywords, notify, sound } }, shared }. The single list used before
// 2026-12-25 ({ keywords, notify, sound }) is kept as shared, the starting list of a channel that has no list of its own.
const settingsOf = entry => {
  if (!entry || typeof entry !== 'object' || !Array.isArray(entry.keywords)) return null;
  const parsed = parseKeywords(entry.keywords.join('\n'));
  return parsed.keywords ? { keywords: parsed.keywords, notify: entry.notify === true, sound: entry.sound !== false } : null;
};
const parseStored = raw => { try { const value = JSON.parse(raw ?? 'null'); return value && typeof value === 'object' ? value : null; } catch { return null; } };
export function readKeywordSettings(raw, streamId) {
  const value = parseStored(raw);
  const own = value?.version === 2 ? settingsOf(value.channels?.[streamId]) : null;
  const shared = value?.version === 2 ? settingsOf(value.shared) : settingsOf(value);
  return own ?? shared ?? { keywords: [], notify: false, sound: true };
}
export function writeKeywordSettings(raw, streamId, settings) {
  const value = parseStored(raw);
  const shared = value?.version === 2 ? settingsOf(value.shared) : settingsOf(value);
  const channels = value?.version === 2 && value.channels && typeof value.channels === 'object' ? { ...value.channels } : {};
  channels[streamId] = { keywords: settings.keywords, notify: settings.notify === true, sound: settings.sound !== false };
  return JSON.stringify({ version: 2, channels, ...(shared ? { shared } : {}) });
}

const node = (tag, text, className) => { const value = document.createElement(tag); if (text !== undefined) value.textContent = text; if (className) value.className = className; return value; };
const snippet = text => text.length > 120 ? text.slice(0, 119) + '…' : text;
const clock = ms => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);
const storage = { get() { try { return localStorage.getItem(STORAGE_KEY); } catch { return null; } }, set(value) { localStorage.setItem(STORAGE_KEY, value); } };

export class KeywordAlerts {
  // controls: the panel's transcript control row (the button goes there). alerts: the panel's alert area. reveal: shows a
  // sentence in the panel's transcript. onChange: called after the keywords change, to mark the transcript again.
  constructor({ streamId, channelName, controls, alerts, reveal, onChange = () => {} }) {
    Object.assign(this, { streamId, channelName, alerts, reveal, onChange });
    this.seen = new Set(); this.detected = []; this.timers = new Set(); this.version = 0;
    this.settings = readKeywordSettings(storage.get(), streamId);
    const tools = node('div', undefined, 'keyword-tools');
    this.button = node('button', '', 'keyword-button'); this.button.type = 'button';
    this.count = node('span', '', 'keyword-count'); this.count.setAttribute('role', 'status'); this.count.hidden = true;
    this.button.addEventListener('click', () => this.show()); tools.append(this.button, this.count); controls.append(tools);
    this.dialog = node('dialog', undefined, 'keyword-dialog'); const title = 'keyword-title-' + streamId;
    this.dialog.setAttribute('aria-labelledby', title);
    this.dialog.innerHTML = '<form class="keyword-form"><h2 id="' + title + '"></h2>'
      + '<p class="help">이 방송의 회의록 받아쓰기에서 키워드를 찾습니다. 키워드가 들어간 AI 후보정 문장은 받아쓰기에서 강조하고, 새로 올라온 문장에 키워드가 나오면 이 방송 화면에 알림을 표시합니다. 설정은 이 브라우저에 방송별로 저장되며 이 페이지가 열려 있을 때만 작동합니다. 받아쓰기에서 키워드를 잘못 적은 문장은 찾지 못합니다.</p>'
      + '<label>키워드(쉼표나 줄바꿈으로 구분, 20개까지)<textarea rows="4" maxlength="1000" placeholder="예: 제2공항, 버스 준공영제, 애월"></textarea></label>'
      + '<label class="check"><input type="checkbox" name="notify"> 다른 창을 보고 있을 때 브라우저 알림 보내기</label>'
      + '<label class="check"><input type="checkbox" name="sound"> 알림 소리 켜기</label>'
      + '<p class="keyword-error" role="alert" hidden></p>'
      + '<div class="row"><button type="submit">저장</button><button type="button" class="secondary clear">모두 지우기</button><button type="button" class="secondary close">닫기</button></div>'
      + '<h3>최근 감지한 문장</h3><ul class="keyword-history"></ul></form>';
    document.body.append(this.dialog);
    const find = selector => this.dialog.querySelector(selector);
    this.title = find('h2'); this.input = find('textarea'); this.notify = find('[name=notify]'); this.sound = find('[name=sound]'); this.error = find('.keyword-error');
    if (!('Notification' in window)) { this.notify.disabled = true; this.notify.parentElement.append(' (이 브라우저는 지원하지 않습니다)'); }
    find('form').addEventListener('submit', event => { event.preventDefault(); this.save(); });
    find('.clear').addEventListener('click', () => { this.input.value = ''; this.save(); });
    find('.close').addEventListener('click', () => this.dialog.close());
    this.renderButton();
  }
  get keywords() { return this.settings.keywords; }
  // Keywords found in a sentence of this broadcast, or an empty list.
  matches(text) { return this.settings.keywords.length ? matchKeywords(text, this.settings.keywords) : []; }
  show() {
    this.title.textContent = '키워드 알림 · ' + this.channelName();
    this.input.value = this.settings.keywords.join(', '); this.notify.checked = this.settings.notify; this.sound.checked = this.settings.sound;
    this.error.hidden = true; this.renderHistory(); this.dialog.showModal(); this.input.focus();
  }
  async save() {
    const parsed = parseKeywords(this.input.value);
    if (parsed.error) { this.error.textContent = parsed.error; this.error.hidden = false; return; }
    let notify = this.notify.checked && !this.notify.disabled; let note = '';
    if (notify && Notification.permission === 'default') notify = await Notification.requestPermission() === 'granted';
    if (notify && Notification.permission !== 'granted') notify = false;
    if (this.notify.checked && !notify) note = '브라우저 알림이 허용되지 않아 화면 알림만 표시합니다. 주소창 왼쪽의 사이트 설정에서 알림을 허용할 수 있습니다.';
    if (this.sound.checked) this.prepareSound();
    this.settings = { keywords: parsed.keywords, notify, sound: this.sound.checked };
    try { storage.set(writeKeywordSettings(storage.get(), this.streamId, this.settings)); }
    catch { note = (note ? note + ' ' : '') + '이 브라우저에서는 설정을 저장할 수 없어 이번 방문 동안만 적용합니다.'; }
    this.version++; this.renderButton(); this.onChange();
    if (note) { this.error.textContent = note; this.error.hidden = false; this.notify.checked = notify; return; }
    this.dialog.close();
  }
  renderButton() {
    const count = this.settings.keywords.length;
    this.button.textContent = count ? '키워드 알림 ' + count + '개' : '키워드 알림';
    this.button.setAttribute('aria-pressed', String(count > 0));
    if (!count) this.count.hidden = true;
  }
  // Number of sentences of the transcript that contain a keyword, shown beside the button.
  showCount(found) {
    this.count.hidden = !this.settings.keywords.length;
    this.count.textContent = found ? '키워드 문장 ' + found + '개' : '키워드 문장 없음';
  }
  renderHistory() {
    const list = this.dialog.querySelector('.keyword-history');
    if (!this.detected.length) { list.replaceChildren(node('li', '아직 감지한 문장이 없습니다.', 'help')); return; }
    list.replaceChildren(...this.detected.map(item => {
      const row = node('li'); row.append(node('p', clock(item.at) + ' · ‘' + item.keywords.join('’, ‘') + '’', 'help'), node('p', snippet(item.text), 'keyword-snippet'));
      const open = node('button', '이 문장 보기', 'secondary'); open.type = 'button';
      open.addEventListener('click', () => { this.dialog.close(); this.reveal(item.segment_id); });
      row.append(open); return row;
    }));
  }
  // A sentence of another broadcast, a sentence seen before or one without a keyword raises nothing.
  inspect(segment) {
    if (segment?.stream_id !== this.streamId || segment.ai_corrected !== true || this.seen.has(segment.segment_id)) return;
    const keywords = this.matches(segment.text); if (!keywords.length) return;
    if (this.seen.size > 5000) this.seen.clear();
    this.seen.add(segment.segment_id);
    const item = { segment_id: segment.segment_id, text: segment.text, keywords, at: Date.now() };
    this.detected = [item, ...this.detected].slice(0, 20);
    if (this.dialog.open) this.renderHistory();
    this.toast(item); if (this.settings.sound) this.beep();
    if (this.settings.notify && document.visibilityState === 'hidden' && Notification.permission === 'granted') {
      const notice = new Notification('JC-LIVE · ‘' + keywords[0] + '’ 감지', { body: this.channelName() + ': ' + snippet(item.text), tag: 'jc-keyword-' + item.segment_id });
      notice.addEventListener('click', () => { window.focus(); notice.close(); this.reveal(item.segment_id); });
    }
  }
  toast(item) {
    const box = node('div', undefined, 'keyword-toast');
    const title = node('p', undefined, 'keyword-toast-title'); title.append(node('strong', '‘' + item.keywords.join('’, ‘') + '’'), ' 감지 · ' + clock(item.at));
    const actions = node('div', undefined, 'row');
    const open = node('button', '이 문장 보기', 'secondary'); open.type = 'button';
    const close = node('button', '닫기', 'secondary'); close.type = 'button';
    open.addEventListener('click', () => { box.remove(); this.reveal(item.segment_id); }); close.addEventListener('click', () => box.remove());
    actions.append(open, close); box.append(title, node('p', snippet(item.text), 'keyword-snippet'), actions);
    this.alerts.prepend(box); while (this.alerts.children.length > 3) this.alerts.lastElementChild.remove();
    const timer = setTimeout(() => { this.timers.delete(timer); box.remove(); }, 30_000); this.timers.add(timer);
  }
  // A context created during the save click is allowed to play later alert sounds.
  prepareSound() {
    try { this.audio ??= new AudioContext(); this.audio.resume().catch(() => {}); } catch { this.audio = null; }
  }
  beep() {
    if (!this.audio || this.audio.state !== 'running') return;
    const tone = this.audio.createOscillator(); const gain = this.audio.createGain(); const start = this.audio.currentTime;
    tone.frequency.value = 880; gain.gain.setValueAtTime(0.08, start); gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.18);
    tone.connect(gain).connect(this.audio.destination); tone.start(start); tone.stop(start + 0.2);
  }
  dispose() {
    for (const timer of this.timers) clearTimeout(timer); this.timers.clear();
    if (this.dialog.open) this.dialog.close(); this.dialog.remove(); this.audio?.close().catch(() => {});
  }
}
