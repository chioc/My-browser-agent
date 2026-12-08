// mock 実装：外部送信なし・API キー不要。受け取った内容を calls に記録する（テスト用）。
// scenario: normal | timeout（応答しない） | error（API エラー） | offline | bogus_source（存在しない出典を混ぜる）
import { AIError } from './errors.js';
import { NOT_FOUND_TEXT } from './prompt.js';

function extractExcerpts(input) {
  const out = [];
  const re = /\[([A-C])\]\n<<<\n([\s\S]*?)\n>>>/g;
  let m;
  while ((m = re.exec(input))) out.push({ label: m[1], text: m[2] });
  return out;
}

function findNextStep(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const l of lines) {
    const m = /^(?:次にやること|次回|次に|TODO)[\s:：は]*(.+)$/.exec(l);
    if (m) return m[1].replace(/^[「『]|[」』。]$/g, '').trim();
  }
  return null;
}

export function createMockProvider({ scenario = 'normal' } = {}) {
  const provider = {
    name: 'mock',
    configured: true,
    scenario,
    calls: [],
    async generate(payload) {
      this.calls.push({ instructions: payload.instructions, input: payload.input });
      switch (this.scenario) {
        case 'timeout':
          return new Promise((resolve) => setTimeout(resolve, 10 * 60 * 1000).unref());
        case 'error':
          throw new AIError('API_ERROR', { httpStatus: 500 });
        case 'offline':
          throw new AIError('OFFLINE');
        default:
          break;
      }
      const excerpts = extractExcerpts(payload.input);
      const steps = [];
      const sources = [];
      for (const e of excerpts) {
        const s = findNextStep(e.text);
        if (s && steps.length < 2) {
          steps.push(`（デモ）${s}`);
          sources.push(e.label);
        }
      }
      const firstLine = (excerpts[0]?.text.split('\n').find((l) => l.trim()) || '').trim();
      const answer = {
        summary: excerpts.length
          ? `（デモ回答）[${excerpts[0].label}] は「${[...firstLine].slice(0, 40).join('')}」についてのメモです。`
          : NOT_FOUND_TEXT,
        next_steps: steps,
        unknowns: steps.length ? [] : [NOT_FOUND_TEXT],
        sources,
      };
      if (this.scenario === 'bogus_source') answer.sources = [...sources, 'Z', 'D'];
      return answer;
    },
  };
  return provider;
}
