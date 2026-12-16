import test from 'node:test';
import assert from 'node:assert/strict';
import { heardTerms } from '../src/heard-terms.mjs';
import { publicText } from '../src/silence-filter.mjs';
import { correctionIssue } from '../src/ai-correction.mjs';
import { correctionPrompt } from '../src/correction-prompt.mjs';

test('민선 9기 heard as a word is written 민선 9기 and keeps the particle after it', () => {
  for (const [heard, written] of [
    ['민선국이 도정 출범 이후 첫 번째 본 예산', '민선 9기 도정 출범 이후 첫 번째 본 예산'],
    ['민선국위가 출범한 지 넉 달이 지났습니다.', '민선 9기가 출범한 지 넉 달이 지났습니다.'],
    ['저희 민선국위에서는', '저희 민선 9기에서는'], ['민선 국위를 평가하는 것은', '민선 9기를 평가하는 것은'],
    ['민성국의의 첫 본예산', '민선 9기의 첫 본예산'], ['민성국에 들어서는', '민선 9기에 들어서는'], ['민선국에서 지금', '민선 9기에서 지금'],
    ['민성국기 출범 도민소통행사', '민선 9기 출범 도민소통행사'], ['민상국이 출범 초기', '민선 9기 출범 초기'], ['민성국이가 2035', '민선 9기가 2035'],
    ['민성 9기 도정이', '민선 9기 도정이'], ['우리 민성고기 위성곤 도정이', '우리 민선 9기 위성곤 도정이'], ['민성 고개 슬로건인', '민선 9기 슬로건인'], ['민성부기 도정에서도', '민선 9기 도정에서도'], ['민선 8교와 민선 9교의 정책 방향', '민선 8기와 민선 9기의 정책 방향'],
    ['국의 도정이 와서', '9기 도정이 와서'], ['국이 도정의 핵심 공약', '9기 도정의 핵심 공약'], ['구기도정', '9기 도정'], ['국위 도정', '9기 도정']])
    assert.equal(heardTerms(heard), written, heard);
});
test('other words with 국 after 민선 or inside a word stay', () => {
  for (const text of ['전국의 도정', '민선 국회의원', '분민성 국장님께', '민성국 국장님', '민선 8기 공약', '민선 9기관', '지난 도정'])
    assert.equal(heardTerms(text), text);
  assert.equal(heardTerms(null), null);
});
test('public sentences, the correction input and the correction check use the 민선 9기 spelling', () => {
  assert.equal(publicText('제주 사삼과 민선국이 도정'), '제주 4.3과 민선 9기 도정');
  const input = JSON.parse(correctionPrompt({ segments: [{ id: 'S0', text: '민성국위 공약 사업' }] })[1].content);
  assert.equal(input.segments[0].text, '민선 9기 공약 사업');
  const source = '민성국이 도정에 아쉬움을 표명하면서 질의를 드리겠습니다.';
  assert.equal(correctionIssue(source, '민선 9기 도정에 아쉬움을 표명하면서 질의를 드리겠습니다.'), null);
  assert.equal(correctionIssue(source, source), null);
  assert.equal(correctionIssue(source, '민선 8기 도정에 아쉬움을 표명하면서 질의를 드리겠습니다.'), 'numbers');
});
