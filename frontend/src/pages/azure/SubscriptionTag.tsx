import { useEffect, useSyncExternalStore } from 'react';
import { Button, Space, Tag, Tooltip } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { quotaCache, type Scope, type SubscriptionKind } from '../../azure';
import { typeExpired } from './quotaCache';

const plans: Record<SubscriptionKind, [string, string, string]> = {
  student: ['学生订阅', 'Azure for Students', 'blue'],
  student_starter: ['学生入门订阅', 'Students Starter', 'blue'],
  free_trial: ['免费试用', 'Free trial', 'green'],
  paid: ['付费订阅', 'Paid', 'orange'],
  prepaid: ['预付费订阅', 'Prepaid', 'purple'],
  benefit: ['其他权益订阅', 'Other benefit', 'purple'],
  unknown: ['未知类型', 'Unknown type', 'default'],
};

type Props = { zh: boolean; scope: Scope; mode: 'list' | 'selected' | 'details' | 'cached' };

export default function SubscriptionTag({ zh, scope, mode }: Props) {
  const entry = quotaCache.forScope(scope).subscriptionType;
  const { data, updatedAt, error, loading } = useSyncExternalStore(entry.subscribe, entry.get);
  useEffect(() => {
    // Never fan out across every account when the management table opens.
    if (mode === 'selected' || mode === 'details') void entry.load();
  }, [entry, mode]);

  if (mode === 'cached' && !data) return null;
  if (mode === 'list' && !data && !error) {
    return (
      <Button type="link" size="small" loading={loading} onClick={() => void entry.load()}>
        {zh ? '识别类型' : 'Identify type'}
      </Button>
    );
  }
  const [cn, en, color] = plans[data?.kind ?? 'unknown'] ?? plans.unknown;
  const pending = !data && !error;
  const previous = !!data && (!!error || typeExpired(updatedAt));
  const refresh = zh ? '刷新订阅类型' : 'Refresh subscription type';
  let label = zh ? cn : en;
  if (pending) label = zh ? '识别中' : 'Checking';
  else if (previous) label += zh ? '（上次）' : ' (cached)';
  const hint = error
    ? (zh ? '未能读取订阅类型，可手动重试。' : 'Could not read the plan. Retry manually. ') + error
    : data?.kind === 'unknown'
      ? zh
        ? 'Azure 返回的计费属性不足以确认订阅类型。'
        : 'Azure billing properties are inconclusive.'
      : zh
        ? '根据 Azure 计费属性识别，免费服务和赠金需单独核实。'
        : 'Based on Azure billing properties. Free services and credits are separate.';
  return (
    <Space size={2}>
      <Tooltip
        title={
          <>
            {hint}
            {updatedAt && (
              <div>
                {zh ? '上次识别 ' : 'Last checked '}
                {new Date(updatedAt).toLocaleString()}
              </div>
            )}
          </>
        }
      >
        <Tag color={error || previous ? 'default' : color} style={{ marginInlineEnd: 0 }}>
          {label}
        </Tag>
      </Tooltip>
      {mode !== 'cached' && (mode !== 'selected' || error) && (
        <Button
          type="text"
          size="small"
          title={refresh}
          aria-label={refresh}
          icon={<ReloadOutlined />}
          loading={loading}
          onClick={() => void entry.refresh()}
        />
      )}
    </Space>
  );
}
