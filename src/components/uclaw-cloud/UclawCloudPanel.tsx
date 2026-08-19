import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  RotateCw,
  WalletCards,
} from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { hostApi } from '@/lib/host-api';
import { useUclawAuthStore } from '@/stores/uclaw-auth';

function formatTokens(value?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '不可用';
  return `${value.toLocaleString()} tokens`;
}

export function UclawCloudPanel() {
  const status = useUclawAuthStore((s) => s.status);
  const balance = useUclawAuthStore((s) => s.balance);
  const refreshBalance = useUclawAuthStore((s) => s.refreshBalance);
  const getRechargeUrl = useUclawAuthStore((s) => s.getRechargeUrl);
  const getApiKey = useUclawAuthStore((s) => s.getApiKey);
  const rotateKey = useUclawAuthStore((s) => s.rotateKey);
  const adoptKey = useUclawAuthStore((s) => s.adoptKey);
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [apiKeyCopied, setApiKeyCopied] = useState(false);
  const [rechargeUrl, setRechargeUrl] = useState<string | null>(null);
  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false);
  const [adoptValue, setAdoptValue] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);

  const resolvedBalance = balance ?? status?.balance ?? null;
  const apiKeyMasked = resolvedBalance?.apiKeyMasked || status?.apiKeyMasked || '-';
  const balanceLabel = resolvedBalance?.available ? formatTokens(resolvedBalance.remainTokens) : '不可用';
  const legacyUnrecoverable = status?.legacyUnrecoverable === true;
  // U-Claw is a no-login product: the cloud account is bound to this device's
  // hardware fingerprint, so there is no phone number and no logout concept.
  const accountLabel = '设备账户';

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await refreshBalance();
      toast.success('余额已刷新');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setRefreshing(false);
    }
  }

  async function handleOpenRecharge() {
    try {
      const url = await getRechargeUrl();
      setRechargeUrl(url);
      await hostApi.shell.openExternal(url);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleCopyRechargeUrl() {
    try {
      const url = rechargeUrl ?? await getRechargeUrl();
      setRechargeUrl(url);
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleCopyApiKey() {
    try {
      const apiKey = await getApiKey();
      if (!apiKey) {
        throw new Error('暂无可复制的 API Key');
      }
      await navigator.clipboard.writeText(apiKey);
      setApiKeyCopied(true);
      setTimeout(() => setApiKeyCopied(false), 1500);
      toast.success('API Key 已复制');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleRotate() {
    setKeyBusy(true);
    try {
      toast.success(await rotateKey() || '已换成新密钥');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleAdopt() {
    setKeyBusy(true);
    try {
      toast.success(await adoptKey(adoptValue) || '已启用这把密钥');
      setAdoptValue('');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setKeyBusy(false);
    }
  }

  return (
    <Card
      data-testid="uclaw-cloud-panel"
      className="overflow-hidden rounded-2xl border border-black/10 bg-transparent shadow-none dark:border-white/10"
    >
      <button
        type="button"
        data-testid="uclaw-cloud-toggle"
        className="flex w-full flex-col gap-3 px-5 py-4 text-left transition-colors hover:bg-black/5 dark:hover:bg-white/5 sm:flex-row sm:items-center sm:justify-between"
        onClick={() => setOpen((value) => !value)}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <WalletCards className="h-5 w-5 shrink-0 text-primary" />
          <span className="shrink-0 text-[15px] font-semibold text-foreground">虾盘云</span>
          <Badge
            variant="secondary"
            className="shrink-0 rounded-full px-2.5 py-0.5 text-[11px]"
          >
            {accountLabel}
          </Badge>
          <span
            data-testid="uclaw-cloud-key"
            className="truncate font-mono text-[13px] text-muted-foreground"
          >
            {apiKeyMasked}
          </span>
          {/* 折叠着也要能看见 —— 客户不会为了看警告去点开面板。 */}
          {legacyUnrecoverable && (
            <span
              data-testid="uclaw-cloud-legacy-warning-badge"
              className="flex shrink-0 items-center gap-1 text-[12px] text-amber-700 dark:text-amber-400"
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              老余额需找回
            </span>
          )}
        </div>
        <div className="flex w-full shrink-0 items-center justify-between gap-3 sm:w-auto sm:justify-start">
          <span className="text-[14px] font-medium text-foreground">余额 {balanceLabel}</span>
          {open ? (
            <ChevronUp className="h-5 w-5 text-muted-foreground" />
          ) : (
            <ChevronDown className="h-5 w-5 text-muted-foreground" />
          )}
        </div>
      </button>

      {open && (
        <CardContent className="space-y-5 border-t border-black/10 px-5 pb-5 pt-4 dark:border-white/10">
          {/*
            这台机器迁移过、但本地配置丢了。老余额技术上找不回来 —— 必须明说，
            不能默默给个 ¥0 的新钱包让客户以为钱蒸发了。丢状态不可怕，
            丢了还装作没丢才可怕。
          */}
          {legacyUnrecoverable && (
            <div
              data-testid="uclaw-cloud-legacy-warning"
              className="flex gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" />
              <div className="min-w-0 space-y-1 text-[13px] leading-relaxed">
                <p className="font-semibold text-amber-700 dark:text-amber-400">老余额需要人工找回</p>
                <p className="text-muted-foreground">
                  本机之前的配置丢失了，已经为你启用一个新钱包。原来的余额还在，但这台机器
                  自动认不回来 —— 请<strong className="font-medium text-foreground">凭充值订单号联系客服</strong>找回。
                  如果你手上有原来那把密钥，也可以直接在下面「填入已有密钥」里填回去。
                </p>
              </div>
            </div>
          )}

          <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="space-y-4 rounded-xl border border-black/10 p-4 dark:border-white/10">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[14px] font-semibold text-foreground">账号信息</span>
                <Badge variant="secondary" className="rounded-full px-3 py-1">
                  {accountLabel}
                </Badge>
              </div>
              <dl className="space-y-3 text-[13px]">
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">API Key</dt>
                  <dd className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate font-mono text-[12px] text-foreground/80">{apiKeyMasked}</span>
                    <Button
                      type="button"
                      data-testid="uclaw-cloud-copy-api-key"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 shrink-0 rounded-full"
                      onClick={() => void handleCopyApiKey()}
                      aria-label="复制 API Key"
                    >
                      {apiKeyCopied ? (
                        <Check className="h-3.5 w-3.5 text-green-500" />
                      ) : (
                        <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                      )}
                    </Button>
                  </dd>
                </div>
                <p className="text-[12px] leading-relaxed text-muted-foreground">
                  该账号与本设备绑定，无需登录即可使用。密钥由服务端签发，
                  <strong className="font-medium text-foreground">请自行备份</strong>——
                  它就是你的钱包，换电脑时填回去余额就跟着走。
                </p>
              </dl>

              <div className="space-y-3 border-t border-black/10 pt-3 dark:border-white/10">
                <span className="text-[13px] font-semibold text-foreground">密钥管理</span>

                <div className="space-y-1.5">
                  <Button
                    type="button"
                    data-testid="uclaw-cloud-rotate-key"
                    variant="outline"
                    className="h-9 w-full rounded-lg"
                    disabled={keyBusy}
                    onClick={() => setRotateConfirmOpen(true)}
                  >
                    <RotateCw className="mr-2 h-3.5 w-3.5" />
                    换一把密钥
                  </Button>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    怀疑密钥泄露时用。余额留在钱包里跟着你走，旧密钥当场作废。
                  </p>
                </div>

                <div className="space-y-1.5">
                  <div className="flex gap-2">
                    <Input
                      data-testid="uclaw-cloud-adopt-key-input"
                      value={adoptValue}
                      onChange={(event) => setAdoptValue(event.target.value)}
                      placeholder="sk-..."
                      spellCheck={false}
                      autoComplete="off"
                      className="h-9 min-w-0 flex-1 font-mono text-[12px]"
                      aria-label="填入已有密钥"
                    />
                    <Button
                      type="button"
                      data-testid="uclaw-cloud-adopt-key"
                      variant="outline"
                      className="h-9 shrink-0 rounded-lg"
                      disabled={keyBusy || !adoptValue.trim()}
                      onClick={() => void handleAdopt()}
                    >
                      <KeyRound className="mr-1.5 h-3.5 w-3.5" />
                      启用
                    </Button>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    填入已有密钥：换电脑、重装、或者找回老钱包时用。验证通过才会保存。
                  </p>
                </div>
              </div>
            </div>

            <div className="space-y-3 rounded-xl border border-black/10 p-4 dark:border-white/10">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[13px] text-muted-foreground">余额 {balanceLabel}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 rounded-full px-3"
                  onClick={() => void handleRefresh()}
                  disabled={refreshing}
                >
                  <RefreshCw className={`mr-1.5 h-3.5 w-3.5${refreshing ? ' animate-spin' : ''}`} />
                  刷新
                </Button>
              </div>

              <Button
                type="button"
                data-testid="uclaw-cloud-recharge-button"
                className="h-11 w-full rounded-xl"
                onClick={() => void handleOpenRecharge()}
              >
                <ExternalLink className="mr-2 h-4 w-4" />
                去充值
              </Button>

              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-lg bg-black/5 px-3 py-2 text-left dark:bg-white/5"
                onClick={() => void handleCopyRechargeUrl()}
              >
                <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                  {rechargeUrl || '点击复制充值链接'}
                </span>
                {copied ? (
                  <Check className="h-3.5 w-3.5 shrink-0 text-green-500" />
                ) : (
                  <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
              </button>
            </div>
          </div>
        </CardContent>
      )}

      <ConfirmDialog
        open={rotateConfirmOpen}
        title="换一把密钥？"
        message={
          '换完之后，现在这把密钥立刻失效 —— 别处（其它电脑、脚本、另一份安装）如果还在用它，都要改成新的。\n\n'
          + '余额不受影响：它记在钱包上，不记在密钥上。'
        }
        confirmLabel="换"
        cancelLabel="算了"
        variant="destructive"
        onConfirm={async () => {
          setRotateConfirmOpen(false);
          await handleRotate();
        }}
        onCancel={() => setRotateConfirmOpen(false)}
      />
    </Card>
  );
}

export default UclawCloudPanel;
