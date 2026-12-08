// AI 呼び出しのエラー。オフライン・未設定・API エラー・タイムアウトを区別する。
// API キーや API の生のエラーメッセージは画面に出さない。

const MESSAGES = {
  NOT_CONFIGURED: {
    status: 503,
    retryable: false,
    message: 'OpenAI モードの設定が足りません（OPENAI_API_KEY または OPENAI_MODEL が未設定）。',
    hint: 'README の「OpenAI API の有効化」に沿って .env を設定し、アプリを再起動してください。設定するまでは AI_PROVIDER=mock で使えます。',
  },
  OFFLINE: {
    status: 502,
    retryable: true,
    message: 'OpenAI API に接続できません（オフライン、または通信の問題）。',
    hint: 'インターネット接続を確認してから「もう一度送る」を押してください。自動では再送しません。',
  },
  TIMEOUT: {
    status: 504,
    retryable: true,
    message: '応答が時間内に返りませんでした（タイムアウト）。',
    hint: '少し待ってから「もう一度送る」を押してください。自動では再送しません。',
  },
  API_ERROR: {
    status: 502,
    retryable: true,
    message: 'OpenAI API がエラーを返しました。',
    hint: '時間をおいて「もう一度送る」を押してください。続く場合は README の「トラブル時の切り分け」を参照してください。',
  },
  BAD_RESPONSE: {
    status: 502,
    retryable: true,
    message: 'AI の応答を読み取れませんでした。',
    hint: '「もう一度送る」で再試行できます。続く場合は OPENAI_MODEL が構造化出力（JSON Schema）に対応しているか確認してください。',
  },
};

const API_HINTS = {
  400: 'リクエストが受け付けられませんでした。OPENAI_MODEL の値が正しいか確認してください。',
  401: 'API キーが無効です。OPENAI_API_KEY を確認し、アプリを再起動してください。',
  403: 'このキーではこのモデル・機能を使えません。OpenAI のプロジェクト設定を確認してください。',
  404: 'モデルが見つかりません。OPENAI_MODEL の値を確認してください。',
  429: '利用上限・残高不足、または混雑しています。OpenAI の利用状況を確認し、時間をおいてください。',
};

export class AIError extends Error {
  constructor(code, { httpStatus } = {}) {
    const m = MESSAGES[code] || MESSAGES.API_ERROR;
    super(httpStatus ? `${m.message}（HTTP ${httpStatus}）` : m.message);
    this.code = code;
    this.status = m.status;
    this.retryable = m.retryable && !(httpStatus && [400, 401, 403, 404].includes(httpStatus));
    this.hint = (httpStatus && API_HINTS[httpStatus]) || (httpStatus >= 500 ? 'OpenAI 側の一時的な障害の可能性があります。時間をおいて「もう一度送る」を押してください。' : m.hint);
  }
}
