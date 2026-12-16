// 민선 9기 (the provincial administration since 2026-07-01) is read "민선 구기", and Whisper writes it as a word: "민선국이",
// "민성국위", "민선 국의", "민성국에", "민선국기", "민성국익", "민성고기", "민성 고개", "민성부기", or "국이 도정"/"구기 도정" without 민선 (2026-12-16 check: 127
// sentences since 2026-10-21; AI correction kept most of them because 9 is a number the transcript lacks, and changed some
// to 민선 8기). These forms are written 민선 9기 and the particle after them stays ("민선국위가" is "민선 9기가", "민선국에서"
// is "민선 9기에서"). "민성 9기" and "민선 9교" get the 민선 N기 spelling. Other words with 국 after 민선 ("민선 국회", a name
// before "국장님") and 국 inside a word ("전국의 도정") stay.
const NINE = /민[선성상]\s*(?:국([이위의에기익])|구기|고기|고개|부기)/g;
const NUMBERED = /민[선성상]\s*(\d{1,2})\s*[기교](?![가-힣]*(?:관|업|자|계|술|준|간|록))/g;
const ADMINISTRATION = /(?<![가-힣0-9])(?:국이|국위|국의|구기)\s*(?=도정)/g;
export function heardTerms(text) {
  if (typeof text !== 'string' || !/민[선성상]|도정/.test(text)) return text;
  return text.replace(NINE, (_, ending) => '민선 9기' + (ending === '에' ? '에' : ''))
    .replace(NUMBERED, (_, number) => '민선 ' + number + '기').replace(ADMINISTRATION, '9기 ');
}
