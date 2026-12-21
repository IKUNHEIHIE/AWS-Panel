import React, { useEffect, useState } from 'react';
import {
  ClearOutlined,
  DeleteOutlined,
  PlusOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProCard,
  ProFormSelect,
  ProFormText,
  ProFormTextArea,
  ProTable,
} from '@ant-design/pro-components';
import type { ProColumns } from '@ant-design/pro-components';
import { Alert, App, Button, Grid, Popconfirm, Space, Switch, Tag, Typography } from 'antd';
import { AccountSelect } from '../AccountSelect';
import { api } from '../api';
import { readSession, writeSession } from '../storage';
import type { AccountSummary, CloudFrontDist } from '../types';

interface Props {
  lang: 'zh' | 'en';
  accountKey: string;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  onSelectAccount: (id: string) => AccountSummary | null;
  onManageAccounts: () => void;
}

export const CloudFrontPage: React.FC<Props> = ({
  lang,
  accountKey,
  accounts,
  activeAccount,
  onSelectAccount,
  onManageAccounts,
}) => {
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const cacheKey = `awspanel_cf_${accountKey}`;
  const [loading, setLoading] = useState(false);
  const [dists, setDists] = useState<CloudFrontDist[]>(
    () => readSession<{ dists: CloudFrontDist[] }>(cacheKey, { dists: [] }).dists
  );
  const [invalidateId, setInvalidateId] = useState<string | null>(null);
  const [verifyNotice, setVerifyNotice] = useState(false);

  useEffect(() => {
    setDists(readSession<{ dists: CloudFrontDist[] }>(cacheKey, { dists: [] }).dists);
    setVerifyNotice(false);
  }, [cacheKey]);

  const fetchList = async () => {
    setLoading(true);
    try {
      const res = await api.listCloudFront();
      setDists(res.distributions || []);
      writeSession(cacheKey, { dists: res.distributions || [] });
      message.success(
        lang === 'zh'
          ? `已获取 ${res.distributions?.length || 0} 个 CloudFront 分发`
          : `Loaded ${res.distributions?.length || 0} distributions`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setLoading(false);
    }
  };

  const columns: ProColumns<CloudFrontDist>[] = [
    {
      title: 'Distribution ID',
      dataIndex: 'id',
      render: (_, r) => <Typography.Text copyable code>{r.id}</Typography.Text>,
    },
    {
      title: lang === 'zh' ? '分发域名' : 'Domain Name',
      dataIndex: 'domain_name',
      render: (_, r) => (
        <Space size={6}>
          <Typography.Link
            href={`https://${r.domain_name}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            {r.domain_name}
          </Typography.Link>
          <Typography.Text copyable={{ text: `https://${r.domain_name}` }} />
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '源站 (Origins)' : 'Origins',
      dataIndex: 'origins',
      render: (_, r) => (
        <Space direction="vertical" size={2}>
          {r.origins.map((o) => (
            <Typography.Text key={o} type="secondary">
              {o}
            </Typography.Text>
          ))}
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '备用域名 (CNAME)' : 'Aliases',
      dataIndex: 'aliases',
      render: (_, r) =>
        r.aliases.length > 0 ? r.aliases.map((a) => <Tag key={a}>{a}</Tag>) : '-',
    },
    {
      title: lang === 'zh' ? '状态' : 'Status',
      dataIndex: 'status',
      render: (_, r) => (
        <Tag color={r.status === 'Deployed' ? 'green' : 'processing'}>{r.status}</Tag>
      ),
    },
    {
      title: lang === 'zh' ? '启用' : 'Enabled',
      dataIndex: 'enabled',
      render: (_, r) => (
        <Switch
          checked={r.enabled}
          onChange={async (checked) => {
            try {
              await api.toggleCloudFront(r.id, checked);
              message.success(
                checked
                  ? lang === 'zh'
                    ? '已提交启用请求'
                    : 'Enable submitted'
                  : lang === 'zh'
                    ? '已提交禁用请求'
                    : 'Disable submitted'
              );
              await fetchList();
            } catch (e: any) {
              message.error(e.message);
            }
          }}
        />
      ),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      valueType: 'option',
      width: 190,
      render: (_, r) => [
        <Button
          key="inv"
          size="small"
          icon={<ClearOutlined />}
          onClick={() => setInvalidateId(r.id)}
        >
          {lang === 'zh' ? '刷新缓存' : 'Invalidate'}
        </Button>,
        <Popconfirm
          key="del"
          title={
            lang === 'zh'
              ? '删除前请确保该分发已禁用且状态为 Deployed，确认删除？'
              : 'Distribution must be disabled & Deployed before deletion. Continue?'
          }
          onConfirm={async () => {
            try {
              await api.deleteCloudFront(r.id);
              message.success(lang === 'zh' ? '分发已删除' : 'Distribution deleted');
              await fetchList();
            } catch (e: any) {
              message.error(e.message);
            }
          }}
        >
          <Button size="small" danger icon={<DeleteOutlined />} />
        </Popconfirm>,
      ],
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <ProCard bordered size="small">
        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap size={12}>
            <Typography.Text strong>
              {lang === 'zh' ? 'CloudFront 当前账户' : 'CloudFront Account'}
            </Typography.Text>
            <AccountSelect
              accounts={accounts}
              value={activeAccount?.id}
              onChange={(id) => onSelectAccount(id)}
              lang={lang}
              onManageAccounts={onManageAccounts}
              style={{ width: isMobile ? '100%' : 280, minWidth: isMobile ? 220 : 280 }}
            />
          </Space>
          <Tag color="blue">Global (us-east-1)</Tag>
        </Space>
      </ProCard>

      <ProCard title={lang === 'zh' ? '分发管理' : 'Distributions'} bordered headerBordered>
        <Space wrap style={{ marginBottom: 16, width: '100%' }}>
          <Button type="primary" icon={<SearchOutlined />} loading={loading} onClick={fetchList}>
            {lang === 'zh' ? '检查分发' : 'Check Distributions'}
          </Button>

          <ModalForm
            title={lang === 'zh' ? '创建 CloudFront 分发' : 'Create CloudFront Distribution'}
            modalProps={{ destroyOnClose: true }}
            trigger={
              <Button icon={<PlusOutlined />}>
                {lang === 'zh' ? '创建分发' : 'Create Distribution'}
              </Button>
            }
            initialValues={{
              origin_protocol_policy: 'match-viewer',
              viewer_protocol_policy: 'redirect-to-https',
              price_class: 'PriceClass_All',
            }}
            onFinish={async (vals: any) => {
              try {
                const res = await api.createCloudFront(vals);
                setVerifyNotice(false);
                message.success(
                  lang === 'zh'
                    ? `已创建分发 ${res.id} (${res.domain_name})`
                    : `Created ${res.id} (${res.domain_name})`
                );
                await fetchList();
                return true;
              } catch (e: any) {
                const msg = String(e?.message || '');
                if (msg.toLowerCase().includes('must be verified')) {
                  setVerifyNotice(true);
                }
                message.error(msg);
                return false;
              }
            }}
          >
            <ProFormText
              name="origin_domain"
              label={lang === 'zh' ? '源站域名 (Origin Domain)' : 'Origin Domain'}
              placeholder="origin.example.com"
              rules={[{ required: true }]}
              extra={
                lang === 'zh'
                  ? '需填写域名而非纯 IP（EC2 可填公网 DNS 如 ec2-x-x-x-x.us-east-2.compute.amazonaws.com；会自动去除 http(s)://）'
                  : 'Must be a DNS hostname, not a bare IP (e.g. EC2 public DNS; leading http(s):// is stripped automatically)'
              }
            />
            <ProFormSelect
              name="origin_protocol_policy"
              label={lang === 'zh' ? '回源协议策略' : 'Origin Protocol Policy'}
              extra={
                lang === 'zh'
                  ? '若源站仅监听 HTTP 80 端口（未配 HTTPS 证书），请选择 HTTP Only'
                  : 'Choose HTTP Only if your origin only serves HTTP on port 80'
              }
              options={[
                { label: 'Match Viewer (跟随访客)', value: 'match-viewer' },
                { label: 'HTTPS Only', value: 'https-only' },
                { label: 'HTTP Only', value: 'http-only' },
              ]}
            />
            <ProFormSelect
              name="viewer_protocol_policy"
              label={lang === 'zh' ? '访客访问协议' : 'Viewer Protocol Policy'}
              options={[
                { label: 'Redirect HTTP to HTTPS', value: 'redirect-to-https' },
                { label: 'HTTPS Only', value: 'https-only' },
                { label: 'HTTP and HTTPS', value: 'allow-all' },
              ]}
            />
            <ProFormSelect
              name="price_class"
              label={lang === 'zh' ? '价格等级 (节点覆盖)' : 'Price Class'}
              options={[
                { label: 'All Edge Locations (全球全部节点)', value: 'PriceClass_All' },
                { label: 'PriceClass_200 (北美/欧洲/亚洲/中东/非洲)', value: 'PriceClass_200' },
                { label: 'PriceClass_100 (仅北美和欧洲)', value: 'PriceClass_100' },
              ]}
            />
            <ProFormText name="comment" label={lang === 'zh' ? '备注' : 'Comment'} />
          </ModalForm>
        </Space>

        {verifyNotice && (
          <Alert
            type="warning"
            showIcon
            closable
            onClose={() => setVerifyNotice(false)}
            style={{ marginBottom: 16 }}
            message={
              lang === 'zh'
                ? '当前 AWS 账户尚未通过 CloudFront 验证'
                : 'AWS Account Requires CloudFront Verification'
            }
            description={
              lang === 'zh'
                ? 'AWS 返回 AccessDenied：新账户需先在 AWS Support 提交免费验证工单（说明要开通 CloudFront 分发），通过后即可直接在本面板创建、开关与刷新分发。'
                : 'AWS requires new accounts to verify via AWS Support before creating CloudFront distributions.'
            }
          />
        )}

        <ProTable<CloudFrontDist>
          rowKey="id"
          columns={columns}
          dataSource={dists}
          loading={loading}
          scroll={{ x: 'max-content' }}
          search={false}
          options={false}
          pagination={false}
          locale={{
            emptyText: lang === 'zh' ? '点击「检查分发」加载列表' : 'Click Check Distributions to load',
          }}
        />

        <ModalForm
          open={Boolean(invalidateId)}
          onOpenChange={(open) => !open && setInvalidateId(null)}
          modalProps={{ destroyOnClose: true }}
          title={lang === 'zh' ? `刷新缓存 (${invalidateId})` : `Create Invalidation (${invalidateId})`}
          initialValues={{ paths: '/*' }}
          onFinish={async (vals: any) => {
            if (!invalidateId) return false;
            try {
              const paths = String(vals.paths || '/*')
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean);
              const res = await api.invalidateCloudFront(invalidateId, paths);
              message.success(`Invalidation ID: ${res.invalidation_id}`);
              setInvalidateId(null);
              return true;
            } catch (e: any) {
              message.error(e.message);
              return false;
            }
          }}
        >
          <ProFormTextArea
            name="paths"
            label={lang === 'zh' ? '失效路径（每行一个，如 /*）' : 'Object Paths (one per line)'}
            rules={[{ required: true }]}
          />
        </ModalForm>
      </ProCard>
    </Space>
  );
};
