import { useState, type ReactNode } from 'react';
import { Button, Empty, Select, Space, Typography } from 'antd';
import { ProCard } from '@ant-design/pro-components';
import { UserOutlined } from '@ant-design/icons';
import { readSession, writeSession } from '../../storage';
import '../instances/instances.css';
import type { AzureAccount, Subscription } from '../../azure';
import SubscriptionTag from './SubscriptionTag';

const scopeDropdown = {
  popupMatchSelectWidth: false,
  dropdownStyle: { minWidth: 'min(310px, 92vw)', maxWidth: 'min(460px, 92vw)' },
  popupClassName: 'instance-scope-dropdown',
};

export type ScopeProps = {
  lang: 'zh' | 'en';
  accounts: AzureAccount[];
  account?: AzureAccount;
  onSelect: (id: string) => void;
  onManage: () => void;
};

export default function ScopePage({
  lang,
  accounts,
  account,
  onSelect,
  onManage,
  extra,
  children,
  billing,
}: ScopeProps & {
  extra?: ReactNode;
  children: (account: AzureAccount, sub: Subscription) => ReactNode;
  billing?: boolean;
}) {
  const zh = lang === 'zh';
  const [selection, setSelection] = useState(() =>
    readSession<Record<string, string>>('azure_subscriptions', {})
  );
  if (!account)
    return (
      <ProCard bordered>
        <Empty description={zh ? '尚未配置 Azure 账户' : 'No Azure accounts configured'}>
          <Button type="primary" onClick={onManage}>
            {zh ? '添加 Azure 账户' : 'Add Azure account'}
          </Button>
        </Empty>
      </ProCard>
    );
  const sub =
    account.subscriptions.find((s) => s.id === selection[account.id]) ??
    account.subscriptions.find((s) => s.id === account.default_subscription) ??
    account.subscriptions[0];
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <ProCard bordered size="small">
        <div className="instance-scope">
          <div className="instance-field">
            <Typography.Text strong>
              <UserOutlined style={{ color: '#52c41a' }} /> {zh ? '当前账户' : 'Account'}
            </Typography.Text>
            <Select
              {...scopeDropdown}
              aria-label={zh ? 'Azure 账户' : 'Azure account'}
              showSearch
              optionFilterProp="label"
              style={{ width: 260 }}
              value={account.id}
              onChange={onSelect}
              options={accounts.map((a) => ({ value: a.id, label: a.name }))}
            />
          </div>
          <div className="instance-field">
            <Typography.Text strong>{zh ? '订阅' : 'Subscription'}</Typography.Text>
            <Select
              {...scopeDropdown}
              aria-label={zh ? '订阅' : 'Subscription'}
              showSearch
              filterOption={(input, option) =>
                (option?.label + ' ' + option?.value).toLowerCase().includes(input.trim().toLowerCase())
              }
              style={{ width: 210 }}
              disabled={!sub}
              value={sub?.id}
              placeholder={zh ? '无可用订阅' : 'No subscriptions'}
              options={account.subscriptions.map((s) => ({
                value: s.id,
                label: s.name + ' · ' + s.id.slice(-6),
              }))}
              onChange={(id) => {
                const next = { ...selection, [account.id]: id };
                setSelection(next);
                writeSession('azure_subscriptions', next);
              }}
            />
          </div>
          <div className="instance-scope-meta">
            {sub && <SubscriptionTag
              zh={zh}
              mode={billing ? 'cached' : 'selected'}
              scope={{ account_id: account.id, subscription: sub.id }}
            />}
            <Button type="link" onClick={onManage}>
              {zh ? '管理账户' : 'Manage accounts'}
            </Button>
            {sub && extra}
          </div>
        </div>
      </ProCard>
      {sub ? children(account, sub) : (
        <ProCard bordered>
          <Empty description={zh
            ? '此账户没有可用订阅，请切换账户或在账户管理中检查订阅。'
            : 'No subscriptions available. Switch accounts or check subscriptions in account management.'} />
        </ProCard>
      )}
    </Space>
  );
}
