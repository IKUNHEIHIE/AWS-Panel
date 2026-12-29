import { shortRegionName } from './regions';
import { canReuseInventory } from './inventoryCache';
import SubscriptionTag from './SubscriptionTag';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { ProCard, ProTable } from '@ant-design/pro-components';
import { PlusOutlined, EditOutlined, DeleteOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  App,
  Button,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Tag,
  Typography,
  Grid,
} from 'antd';
import {
  azure,
  inventory,
  quotaCache,
  type AzureAccount,
  type AzureInput,
  type Subscription,
} from '../../azure';
import type { SavedProxySummary } from '../../types';

type Props = {
  lang: 'zh' | 'en';
  accounts: AzureAccount[];
  proxies: SavedProxySummary[];
  onRefresh: () => Promise<void>;
  onOpen: (id: string) => void;
};

function DefaultSubscription({ account, zh }: { account: AzureAccount; zh: boolean }) {
  const sub = account.subscriptions.find((s) => s.id === account.default_subscription);
  if (!sub) return <>—</>;
  return (
    <Space direction="vertical" size={2}>
      <span>
        {sub.name} {account.subscriptions.length > 1 && <Tag>{account.subscriptions.length}</Tag>}
      </span>
      <SubscriptionTag
        zh={zh}
        mode="list"
        scope={{ account_id: account.id, subscription: sub.id }}
      />
    </Space>
  );
}

function Distribution({ account, zh }: { account: AzureAccount; zh: boolean }) {
  const source = useMemo(() => inventory.distribution(account), [account]);
  const { regions, checked, total, loading, needsRefresh } = useSyncExternalStore(
    source.subscribe,
    source.get
  );
  let status;
  if (loading) status = zh ? '查询中' : 'Loading';
  else if (needsRefresh) status = zh ? '待刷新' : 'Refresh needed';
  else if (!checked) status = zh ? '待查询' : 'Not queried';
  else if (!regions.length && checked === total) status = zh ? '暂无实例' : 'No instances';
  return (
    <Space wrap size={[4, 4]}>
      {regions.map(([code, count]) => (
        <Tag key={code} title={code} style={{ marginInlineEnd: 0 }}>
          {shortRegionName(code, zh)} × {count}
        </Tag>
      ))}
      {status && <Typography.Text type="secondary">{status}</Typography.Text>}
      {checked > 0 && checked < total && (
        <Typography.Text type="secondary">
          {zh ? `已查 ${checked}/${total} 个订阅` : `${checked}/${total} subscriptions checked`}
        </Typography.Text>
      )}
    </Space>
  );
}

export default function Accounts({ lang, accounts, proxies, onRefresh, onOpen }: Props) {
  const zh = lang === 'zh';
  const { message } = App.useApp();
  const mobile = Grid.useBreakpoint().md === false;
  const [editor, setEditor] = useState<AzureAccount | null>();
  const [form] = Form.useForm<AzureInput>();
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [busy, setBusy] = useState<'test' | 'save'>();
  function edit(account: AzureAccount | null) {
    form.resetFields();
    if (account) form.setFieldsValue(account);
    setSubs(account?.subscriptions ?? []);
    setEditor(account);
  }
  function importJson(text: string) {
    try {
      const data = JSON.parse(text);
      if (!data.tenant || !data.appId || !data.password) throw Error();
      form.setFieldsValue({
        name: data.displayName || form.getFieldValue('name'),
        app_id: data.appId,
        tenant: data.tenant,
        secret: data.password,
        default_subscription: undefined,
      });
      setSubs([]);
      message.success(zh ? '已填入应用信息，请验证订阅' : 'Imported. Verify subscriptions.');
    } catch {
      message.error(
        zh
          ? '需要包含 tenant、appId 和 password 的 JSON'
          : 'Expected tenant, appId and password in JSON'
      );
    }
  }
  async function submit(mode: 'test' | 'save') {
    const values = await form.validateFields().catch(() => null);
    if (!values) return;
    setBusy(mode);
    try {
      const data = { ...values, id: editor?.id };
      if (mode === 'test') {
        const result = await azure.test(data);
        setSubs(result);
        if (!result.some((s) => s.id === values.default_subscription))
          form.setFieldValue('default_subscription', result[0].id);
        message.success(
          zh
            ? '已验证，发现 ' + result.length + ' 个可用订阅'
            : 'Verified enabled subscriptions: ' + result.length
        );
      } else {
        const saved = await azure.save(data);
        if (!editor || values.secret?.trim() || !canReuseInventory(editor, saved)) {
          inventory.clear(saved.id);
        }
        void quotaCache
          .forScope({
            account_id: saved.id,
            subscription: saved.default_subscription,
          })
          .subscriptionType.load();
        message.success(zh ? 'Azure 账户已验证并保存' : 'Azure account verified and saved');
        setEditor(undefined);
        form.resetFields();
        await onRefresh();
      }
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setBusy(undefined);
    }
  }
  const required = [{ required: true, whitespace: true }];
  return (
    <>
      <ProCard bordered>
        <ProTable<AzureAccount>
          rowKey="id"
          dataSource={accounts}
          search={false}
          options={false}
          pagination={false}
          scroll={mobile ? undefined : { x: 820 }}
          headerTitle={zh ? 'Azure 账户' : 'Azure accounts'}
          toolBarRender={() => [
            <Button
              key="reload"
              icon={<ReloadOutlined />}
              onClick={onRefresh}
              aria-label={zh ? '刷新' : 'Refresh'}
            />,
            <Button key="add" type="primary" icon={<PlusOutlined />} onClick={() => edit(null)}>
              {zh ? '添加账户' : 'Add account'}
            </Button>,
          ]}
          columns={[
            {
              title: zh ? '账户名称' : 'Name',
              render: (_, a) => (
                <Space direction="vertical" size={0}>
                  <Typography.Text strong>{a.name}</Typography.Text>
                  <Typography.Text type="secondary">
                    {a.app_id.slice(0, 8)}…{a.app_id.slice(-4)}
                  </Typography.Text>
                  {mobile && <DefaultSubscription account={a} zh={zh} />}
                  {mobile && <Distribution account={a} zh={zh} />}
                </Space>
              ),
            },
            {
              title: zh ? '默认订阅' : 'Subscription',
              hideInTable: mobile,
              render: (_, a) => <DefaultSubscription account={a} zh={zh} />,
            },
            {
              title: zh ? '实例分布' : 'Instance distribution',
              render: (_, a) => <Distribution account={a} zh={zh} />,
              hideInTable: mobile,
            },
            {
              title: zh ? '出口代理' : 'Proxy',
              hideInTable: mobile,
              render: (_, a) =>
                a.proxy_id
                  ? (proxies.find((p) => p.id === a.proxy_id)?.name ?? '—')
                  : zh
                    ? '本机直连'
                    : 'Direct',
            },
            {
              title: zh ? '操作' : 'Actions',
              width: mobile ? 128 : undefined,
              fixed: mobile ? undefined : 'right',
              valueType: 'option',
              render: (_, a) => (
                <Space wrap>
                  <Button type="link" size="small" onClick={() => onOpen(a.id)}>
                    {zh ? '查看虚拟机' : 'View VMs'}
                  </Button>
                  <Button size="small" icon={<EditOutlined />} onClick={() => edit(a)}>
                    {zh ? '编辑' : 'Edit'}
                  </Button>
                  <Popconfirm
                    title={zh ? '从面板移除此账户？' : 'Remove from panel?'}
                    description={
                      zh ? '仅删除本地配置，保留 Azure 资源。' : 'Azure resources will be retained.'
                    }
                    onConfirm={async () => {
                      try {
                        await azure.remove(a.id);
                        inventory.clear(a.id);
                        await onRefresh();
                      } catch (e: any) {
                        message.error(e.message);
                      }
                    }}
                  >
                    <Button
                      danger
                      size="small"
                      icon={<DeleteOutlined />}
                      aria-label={zh ? '删除' : 'Remove'}
                    />
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </ProCard>
      <Modal
        open={editor !== undefined}
        title={
          editor
            ? zh
              ? '编辑 Azure 账户'
              : 'Edit Azure account'
            : zh
              ? '添加 Azure 账户'
              : 'Add Azure account'
        }
        onCancel={() => {
          setEditor(undefined);
          form.resetFields();
        }}
        maskClosable={false}
        closable={!busy}
        keyboard={!busy}
        forceRender
        footer={
          <Space wrap>
            <Button
              disabled={!!busy}
              onClick={() => {
                setEditor(undefined);
                form.resetFields();
              }}
            >
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button loading={busy === 'test'} disabled={!!busy} onClick={() => submit('test')}>
              {zh ? '验证并读取订阅' : 'Verify subscriptions'}
            </Button>
            <Button
              type="primary"
              loading={busy === 'save'}
              disabled={!!busy}
              onClick={() => submit('save')}
            >
              {zh ? '验证并保存' : 'Verify and save'}
            </Button>
          </Space>
        }
      >
        <Form
          form={form}
          layout="vertical"
          disabled={!!busy}
          autoComplete="off"
          onValuesChange={(v) => {
            if ('tenant' in v || 'app_id' in v) {
              setSubs([]);
              form.setFieldValue('default_subscription', undefined);
            }
          }}
        >
          {!editor && (
            <Form.Item label={zh ? '快速导入（可选）' : 'Quick import (optional)'}>
              <Input.Password
                value=""
                visibilityToggle={false}
                autoComplete="new-password"
                placeholder={
                  zh ? '在此粘贴 Azure 服务主体 JSON' : 'Paste Azure service principal JSON here'
                }
                onPaste={(e) => {
                  e.preventDefault();
                  importJson(e.clipboardData.getData('text'));
                }}
              />
            </Form.Item>
          )}
          <Form.Item name="name" label={zh ? '账户名称' : 'Name'} rules={required}>
            <Input maxLength={80} />
          </Form.Item>
          <Form.Item name="tenant" label={zh ? '租户 ID（tenant）' : 'Tenant ID'} rules={required}>
            <Input />
          </Form.Item>
          <Form.Item name="app_id" label={zh ? '应用 ID（appId）' : 'Client ID'} rules={required}>
            <Input />
          </Form.Item>
          <Form.Item
            name="secret"
            label={zh ? '客户端密钥（password）' : 'Client secret'}
            rules={editor ? [] : required}
          >
            <Input.Password
              autoComplete="new-password"
              placeholder={
                editor ? (zh ? '留空保留原密钥' : 'Leave blank to keep current secret') : ''
              }
            />
          </Form.Item>
          <Form.Item name="proxy_id" label={zh ? '出口代理' : 'Proxy'}>
            <Select
              allowClear
              placeholder={zh ? '本机直连' : 'Direct'}
              options={proxies.map((p) => ({ value: p.id, label: p.name }))}
            />
          </Form.Item>
          <Form.Item name="default_subscription" label={zh ? '默认订阅' : 'Default subscription'}>
            <Select
              placeholder={
                zh
                  ? '验证后可选，默认使用首个启用订阅'
                  : 'Verify first, defaults to first enabled subscription'
              }
              options={subs.map((s) => ({ value: s.id, label: s.name + ' · ' + s.id.slice(-6) }))}
            />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
