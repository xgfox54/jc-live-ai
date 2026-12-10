const verdict = /수정\s*가결|원안\s*가결|가결|부결|보류|찬성|반대|기권/g;
// 잖 is the short form of 지 않 ("있잖습니까", "있지 않습니까").
const negative = /않|잖|아니(?:었|하|합|다|라|에|고|죠|잖|므|면|어|겠|며|냐|요)|아닙|아닌|아닐|없|못(?:했|하|합|한|해|할|되)|(?<![가-힣])(?:안|못)(?:\s+(?=[가-힣])|(?=했|하|합|한|해|할|됩|되|된|돼))/g;
// A range word counts next to an amount ("80% 이상", "3개월 정도", "5천만 원 이하"). Inside other words ("대동소이하고", "이상한",
// "걱정도") and on its own ("이상 질의를 마치겠습니다") it is not a range (2026-11-24: misheard names and words held sentences back).
const AMOUNT = '(?:\\d|[십백천만억%]|퍼센트|[한두세네]|다섯|여섯|일곱|여덟|아홉|열|스물|스무)\\s*(?:[가-힣]{1,2}|[A-Za-z]{1,3})?\\s*';
const qualifier = new RegExp('(?:대략|대강|대충|(?<![가-힣])약|(?<![가-힣])한)\\s*(?=[\\d일이삼사오육칠팔구십백천만억두세네])|최대|최소|(?<=' + AMOUNT + ')(?:이상|이하|미만|초과|이내|가량|정도)', 'g');
// 지방비 is also written with a space ("지방 비매칭"); 구비 followed by 되·하 means "equipped" ("구비돼서").
const funding = /국비|도비|시비|군비|구비(?![되돼하했해])|지방\s*비|자부담/g;

function tokens(text, pattern, canonical = token => token.replace(/\s/g, '')) {
  return Array.from(text.matchAll(pattern), match => canonical(match[0])).join('|');
}

function negation(token) {
  if (token.startsWith('못')) return '못';
  if (token.startsWith('안') || token === '않' || token === '잖') return '안';
  return token === '없' ? '없' : '아니다';
}

function limit(token) {
  return /^(?:약|한|대략|대강|대충|가량|정도)\s*$/.test(token) ? '근사' : token;
}

const digits = [...'영일이삼사오육칠팔구'];
const units = { 십: 10, 백: 100, 천: 1000, 만: 10000, 억: 100000000 };

function spokenMoney(text) {
  return text.replace(/(?<![가-힣\d])([일이삼사오육칠팔구십백천만억]+(?:\s+[일이삼사오육칠팔구십백천만억]+)*)(?=\s*원)/g, (_, words) => {
    let total = 0, group = 0, digit = 0;
    for (const char of words.replace(/\s/g, '')) {
      const unit = units[char];
      if (!unit) digit = digits.indexOf(char);
      else if (unit < 10000) { group += (digit || 1) * unit; digit = 0; }
      else { total += (group + digit || 1) * unit; group = 0; digit = 0; }
    }
    return String(total + group + digit);
  });
}

// The transcript and the correction space a negating 안 or 못 differently ("안됐지만", "안 됐지만"). Each text takes the other's
// spacing for the same word, so only an added or removed negation counts.
function spacing(text, other) {
  for (const match of other.matchAll(/(?<![가-힣])(안|못)\s+([가-힣])/g))
    text = text.replace(new RegExp('(?<![가-힣])' + match[1] + '(?=' + match[2] + ')', 'g'), match[1] + ' ');
  return text;
}

export function meaningIssue(source, candidate, amounts) {
  const decision = tokens(source, verdict);
  if (decision !== tokens(candidate, verdict)) return 'decision';
  if (decision && amounts(source).join('|') !== amounts(candidate).join('|')) return 'decision';
  if (tokens(spacing(source, candidate), negative, negation) !== tokens(spacing(candidate, source), negative, negation)) return 'negation';
  if (tokens(source, qualifier, limit) !== tokens(candidate, qualifier, limit)) return 'qualifier';
  const before = tokens(source, funding);
  const after = tokens(candidate, funding);
  if (before || after) {
    if (before !== after || amounts(spokenMoney(source)).join('|') !== amounts(spokenMoney(candidate)).join('|')) return 'funding';
  }
  return null;
}

export const preservation = '의결 결과와 찬반, 부정 표현, 금액을 부담하는 주체를 그대로 보존합니다. 수량 앞뒤의 약, 한, 최대, 최소, 이상, 미만 등 범위를 나타내는 말도 남깁니다.';
