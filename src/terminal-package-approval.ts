import { ValidationError } from './errors.js';
import { resolveExtensionCapability } from './extensions.js';
import {
  requestUserInput,
  userInputEnabled,
  validateAnswer,
  type UserInputRequest,
  type UserInputAnswer,
  type UserInputResult,
} from './user-input.js';

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/;
const PACKAGE = /^[a-z0-9][a-z0-9+.-]{1,127}$/;
const ALLOW = '許可する';
const DECLINE = 'キャンセル';
interface Proposal {
  id: string;
  terminalId: string;
  version: number;
  manager: 'apt' | 'homebrew';
  packages: string[];
  reason: string;
  expiresAt: number;
  state: string;
}
interface ApprovalContext {
  platform?: string;
  channelId?: string;
}
interface Dependencies {
  resolve?: typeof resolveExtensionCapability;
  fetch?: typeof fetch;
  ask?: typeof requestUserInput;
  now?: () => number;
  maxWaitMs?: number;
}

function proposalFrom(value: unknown, terminalId: string, requestId: string): Proposal {
  if (!value || typeof value !== 'object' || !('request' in value))
    throw new ValidationError('パッケージ追加の依頼を取得できません。');
  const raw = value.request;
  if (!raw || typeof raw !== 'object')
    throw new ValidationError('パッケージ追加の依頼が不正です。');
  const p = raw as Record<string, unknown>;
  if (
    p.id !== requestId ||
    p.terminalId !== terminalId ||
    !Number.isSafeInteger(p.version) ||
    (p.version as number) < 1 ||
    !['apt', 'homebrew'].includes(p.manager as string) ||
    !Array.isArray(p.packages) ||
    p.packages.length < 1 ||
    p.packages.length > 20 ||
    p.packages.some((name) => typeof name !== 'string' || !PACKAGE.test(name)) ||
    new Set(p.packages).size !== p.packages.length ||
    typeof p.reason !== 'string' ||
    p.reason.length > 500 ||
    !Number.isSafeInteger(p.expiresAt) ||
    p.state !== 'pending'
  )
    throw new ValidationError('承認待ちのパッケージ追加依頼がありません。再度依頼してください。');
  return {
    id: requestId,
    terminalId,
    version: p.version as number,
    manager: p.manager as Proposal['manager'],
    packages: [...p.packages] as string[],
    reason: p.reason,
    expiresAt: p.expiresAt as number,
    state: 'pending',
  };
}

/** Only a native Web Chat answer produces the private approval header. Caller flags are not proof. */
export async function approveTerminalPackages(
  flags: Record<string, string>,
  context: ApprovalContext | undefined,
  deps: Dependencies = {}
): Promise<string> {
  const scopeMatch = context?.channelId?.match(/^(?:web-chat|web):(.+)$/);
  if (!userInputEnabled())
    throw new ValidationError('チャット内のユーザー確認が無効なため、追加を実行できません。');
  if (context?.platform !== 'web' || !scopeMatch || !IDENTIFIER.test(scopeMatch[1]))
    throw new ValidationError('パッケージ追加の承認は現在のWebチャットから行ってください。');
  const scope = `web:${scopeMatch[1]}`;
  const terminalId = flags.id,
    requestId = flags.request;
  if (!terminalId || !IDENTIFIER.test(terminalId) || !requestId || !IDENTIFIER.test(requestId))
    throw new ValidationError('terminal_package_approval requires --id and --request');
  const resolve = deps.resolve ?? resolveExtensionCapability;
  const fetcher = deps.fetch ?? fetch;
  const ask = deps.ask ?? requestUserInput;
  const now = deps.now ?? Date.now;
  const runtime = resolve('xangi-workbench', 'terminal');
  if (!runtime) throw new ValidationError('Workbenchの共有ターミナルが起動していません。');
  const origin = new URL(runtime.baseUrl).origin;
  async function call(path: string, approval?: Proposal): Promise<unknown> {
    const current = resolve('xangi-workbench', 'terminal');
    if (
      !current ||
      current.baseUrl !== runtime!.baseUrl ||
      current.authorization !== runtime!.authorization
    )
      throw new ValidationError('Workbenchの接続が変わりました。再度依頼してください。');
    const url = new URL(`/api/agent/terminal/install/${path}`, current.baseUrl);
    if (url.origin !== origin) throw new ValidationError('Invalid terminal service origin');
    if (!approval) {
      url.searchParams.set('id', terminalId);
      url.searchParams.set('requestId', requestId);
    }
    const response = await fetcher(url, {
      method: approval ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: current.authorization,
        'X-Xangi-Actor': 'agent',
        ...(approval
          ? { 'Content-Type': 'application/json', 'X-Xangi-Approved-Request': approval.id }
          : {}),
      },
      ...(approval
        ? {
            body: JSON.stringify({
              id: approval.terminalId,
              version: approval.version,
              requestId: approval.id,
            }),
          }
        : {}),
    });
    if (!response.ok)
      throw new ValidationError(`パッケージ追加の確認に失敗しました (HTTP ${response.status})。`);
    const text = await response.text();
    if (text.length > 100000) throw new ValidationError('パッケージ追加の応答が大きすぎます。');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ValidationError('パッケージ追加の応答が不正です。');
    }
  }
  const proposal = proposalFrom(await call('status'), terminalId, requestId);
  const waitMs = Math.min(proposal.expiresAt - now(), deps.maxWaitMs ?? 300000, 300000);
  if (!Number.isFinite(waitMs) || waitMs <= 0)
    throw new ValidationError('承認の有効期限が切れました。');
  const target =
    proposal.manager === 'homebrew'
      ? 'Workbench実行先のmacOS（Homebrew）'
      : 'Workbench実行先のDebian/Ubuntu（Dockerの場合はそのコンテナ、WSLの場合はそのLinux環境）';
  const question: UserInputRequest = {
    questions: [
      {
        id: 'install',
        header: 'パッケージ追加',
        question: `次のパッケージ追加を許可しますか？\n対象: ${target}\nターミナル: ${proposal.terminalId}\nパッケージ: ${proposal.packages.join(', ')}\n${proposal.reason ? `提案理由（エージェント申告）: ${proposal.reason}\n` : ''}許可後にパッケージ情報を更新し、上記のパッケージを追加します。`,
        options: [
          { label: ALLOW, description: '表示された実行先に、この依頼のパッケージを追加します。' },
          { label: DECLINE, description: '追加しません。' },
        ],
        multiSelect: false,
        allowFreeText: false,
      },
    ],
  };
  const controller = new AbortController();
  let cancelWait!: () => void;
  const cancelled = new Promise<UserInputAnswer>((done) => {
    cancelWait = () => done({ cancelled: true });
  });
  controller.signal.addEventListener('abort', cancelWait, { once: true });
  const timer = setTimeout(() => controller.abort(), waitMs);
  let answer: UserInputAnswer;
  try {
    const result: UserInputResult = await Promise.race([
      ask(scope, 'web', question, controller.signal, async () => undefined),
      cancelled,
    ]);
    if (controller.signal.aborted || now() >= proposal.expiresAt)
      throw new ValidationError('承認の有効期限が切れました。追加は実行していません。');
    if ('unavailable' in result)
      throw new ValidationError('ユーザーの確認を受け付けられませんでした。追加は実行していません。');
    answer = validateAnswer(question, result);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', cancelWait);
    controller.abort();
  }
  const live = proposalFrom(await call('status'), terminalId, requestId);
  if (JSON.stringify(live) !== JSON.stringify(proposal))
    throw new ValidationError('承認対象が変わりました。再度依頼してください。');
  if (now() >= proposal.expiresAt) throw new ValidationError('承認の有効期限が切れました。');
  const approved =
    !('cancelled' in answer) &&
    answer.answers.install?.length === 1 &&
    answer.answers.install[0] === ALLOW;
  const result = await call(approved ? 'execute' : 'reject', proposal);
  return JSON.stringify({
    ...(result && typeof result === 'object' ? result : { result }),
    approved,
  });
}
