// 起動：npm start（.env を読み込み、127.0.0.1 のみで待ち受け）
import { createApp } from './src/app.js';
import { createMockProvider } from './src/ai/mock.js';
import { createOpenAIProvider } from './src/ai/openai.js';

const HOST = '127.0.0.1'; // LAN・インターネットには公開しない（変更不可）
const port = Number(process.env.PORT || 8787);
const memoDir = process.env.MEMO_DIR;
const providerName = (process.env.AI_PROVIDER || 'mock').trim().toLowerCase();
const aiTimeoutMs = Number(process.env.AI_TIMEOUT_MS || 30000);

if (!memoDir) {
  console.error('MEMO_DIR が設定されていません。.env.example を .env にコピーし、MEMO_DIR を設定してください。');
  process.exit(1);
}
if (!['mock', 'openai'].includes(providerName)) {
  console.error('AI_PROVIDER は mock または openai を指定してください。');
  process.exit(1);
}

const aiProvider =
  providerName === 'openai'
    ? createOpenAIProvider({ apiKey: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL, timeoutMs: aiTimeoutMs })
    : createMockProvider({ scenario: process.env.MOCK_SCENARIO || 'normal' });

const { server, store } = createApp({ memoDir, aiProvider, aiTimeoutMs });

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `ポート ${port} は使用中です。.env の PORT を変えるか、起動中のアプリを停止してください。` : `起動に失敗しました（${err.code}）`);
  process.exit(1);
});

server.listen(port, HOST, async () => {
  console.log(`起動しました: http://127.0.0.1:${port}/  （停止は Ctrl+C）`);
  console.log(`AI モード: ${providerName === 'mock' ? 'デモ（mock・外部送信なし）' : aiProvider.configured ? 'OpenAI 接続' : 'OpenAI（未設定：OPENAI_API_KEY / OPENAI_MODEL）'}`);
  console.log(`メモの保存先: ${store.notesDir}`);
  try {
    await store.check();
  } catch (err) {
    console.warn(`注意: ${err.message}`);
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('停止します。');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
