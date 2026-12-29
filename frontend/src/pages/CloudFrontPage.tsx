import React, { useEffect, useMemo, useState } from 'react';
import {
  ClearOutlined,
  DeleteOutlined,
  EditOutlined,
  GlobalOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProCard,
  ProFormDigit,
  ProFormGroup,
  ProFormSelect,
  ProFormSwitch,
  ProFormText,
  ProFormTextArea,
  ProTable,
} from '@ant-design/pro-components';
import type { ProColumns } from '@ant-design/pro-components';
import {
  Alert,
  App,
  Button,
  Descriptions,
  Grid,
  Modal,
  Popconfirm,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { AccountSelect } from '../AccountSelect';
import { useAwsApi } from '../AwsScope';
import { readSession, writeSession } from '../storage';
import type {
  AccountSummary,
  AcmCertificate,
  CloudFrontDist,
  CloudFrontDistConfig,
} from '../types';

interface Props {
  lang: 'zh' | 'en';
  accountKey: string;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  onSelectAccount: (id: string) => AccountSummary | null;
  onManageAccounts: () => void;
}

function parseLines(raw?: string | string[]): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  return items
    .flatMap((s) => String(s).split(/[\n,;\s]+/))
    .map((s) => s.trim())
    .filter(Boolean);
}

function certStatusTag(status: string, lang: 'zh' | 'en') {
  switch (status) {
    case 'ISSUED':
      return <Tag color="green">{lang === 'zh' ? '已签发 (ISSUED)' : 'ISSUED'}</Tag>;
    case 'PENDING_VALIDATION':
      return <Tag color="orange">{lang === 'zh' ? '待 DNS 验证' : 'PENDING_VALIDATION'}</Tag>;
    case 'EXPIRED':
    case 'FAILED':
    case 'REVOKED':
    case 'VALIDATION_TIMED_OUT':
      return <Tag color="red">{status}</Tag>;
    default:
      return <Tag>{status}</Tag>;
  }
}

export const CloudFrontPage: React.FC<Props> = ({
  lang,
  accountKey,
  accounts,
  activeAccount,
  onSelectAccount,
  onManageAccounts,
}) => {
  const api = useAwsApi();
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const cacheKey = `awspanel_cf_${accountKey}`;
  const certCacheKey = `awspanel_cf_certs_${accountKey}`;

  const [activeTab, setActiveTab] = useState<'distributions' | 'certs'>('distributions');
  const [loading, setLoading] = useState(false);
  const [certsLoading, setCertsLoading] = useState(false);
  const [dists, setDists] = useState<CloudFrontDist[]>(
    () => readSession<{ dists: CloudFrontDist[] }>(cacheKey, { dists: [] }).dists
  );
  const [certs, setCerts] = useState<AcmCertificate[]>(
    () => readSession<{ certs: AcmCertificate[] }>(certCacheKey, { certs: [] }).certs
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [editLoadingId, setEditLoadingId] = useState<string | null>(null);
  const [editConfig, setEditConfig] = useState<(CloudFrontDistConfig & { domain_name: string }) | null>(null);
  const [invalidateId, setInvalidateId] = useState<string | null>(null);
  const [verifyNotice, setVerifyNotice] = useState(false);
  const [dnsGuide, setDnsGuide] = useState<{ domain_name: string; aliases: string[] } | null>(null);
  const [inspectCert, setInspectCert] = useState<AcmCertificate | null>(null);

  useEffect(() => {
    setDists(readSession<{ dists: CloudFrontDist[] }>(cacheKey, { dists: [] }).dists);
    setCerts(readSession<{ certs: AcmCertificate[] }>(certCacheKey, { certs: [] }).certs);
    setVerifyNotice(false);
    setDnsGuide(null);
  }, [cacheKey, certCacheKey]);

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

  const fetchCerts = async (silent = false) => {
    setCertsLoading(true);
    try {
      const res = await api.listCloudFrontCerts();
      const list = res.certificates || [];
      setCerts(list);
      writeSession(certCacheKey, { certs: list });
      if (inspectCert) {
        const updated = list.find((c) => c.arn === inspectCert.arn);
        if (updated) setInspectCert(updated);
      }
      if (!silent) {
        message.success(
          lang === 'zh'
            ? `已获取 ${list.length} 张 us-east-1 ACM 证书`
            : `Loaded ${list.length} us-east-1 ACM certificates`
        );
      }
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setCertsLoading(false);
    }
  };

  const certOptions = useMemo(() => {
    return certs.map((c) => {
      const domains = Array.from(new Set([c.domain_name, ...(c.subject_alternative_names || [])])).filter(Boolean);
      const statusLabel =
        c.status === 'ISSUED'
          ? lang === 'zh'
            ? '已签发'
            : 'ISSUED'
          : c.status === 'PENDING_VALIDATION'
            ? lang === 'zh'
              ? '待验证'
              : 'PENDING'
            : c.status;
      return {
        label: `[${statusLabel}] ${domains.join(', ')}`,
        value: c.arn,
        disabled: c.status !== 'ISSUED',
      };
    });
  }, [certs, lang]);

  const openEditModal = async (dist: CloudFrontDist) => {
    setEditLoadingId(dist.id);
    try {
      const [cfg] = await Promise.all([
        api.getCloudFrontConfig(dist.id),
        certs.length === 0 ? fetchCerts(true) : Promise.resolve(),
      ]);
      setEditConfig({ ...cfg, domain_name: dist.domain_name });
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setEditLoadingId(null);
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
      title: lang === 'zh' ? '自定义域名 (CNAME)' : 'Custom Domains',
      dataIndex: 'aliases',
      render: (_, r) =>
        r.aliases.length > 0 ? (
          <Space direction="vertical" size={4}>
            <Space wrap size={4}>
              {r.aliases.map((a) => (
                <Tag key={a} color="cyan" icon={<GlobalOutlined />}>
                  <Typography.Link
                    href={`https://${a}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ color: 'inherit' }}
                  >
                    {a}
                  </Typography.Link>
                </Tag>
              ))}
            </Space>
            <Button
              type="link"
              size="small"
              style={{ padding: 0, height: 'auto', fontSize: 12 }}
              onClick={() => setDnsGuide({ domain_name: r.domain_name, aliases: r.aliases })}
            >
              {lang === 'zh' ? '查看 DNS CNAME 配置' : 'View DNS CNAME Guide'}
            </Button>
          </Space>
        ) : (
          <Typography.Text type="secondary">-</Typography.Text>
        ),
    },
    {
      title: lang === 'zh' ? '状态' : 'Status',
      dataIndex: 'status',
      render: (_, r) => (
        <Space size={4}>
          <Tag color={r.status === 'Deployed' ? 'green' : 'processing'}>{r.status}</Tag>
          {r.acm_certificate_arn && (
            <Tooltip title={r.acm_certificate_arn}>
              <Tag color="blue" icon={<SafetyCertificateOutlined />}>
                ACM SSL
              </Tag>
            </Tooltip>
          )}
        </Space>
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
      width: 240,
      render: (_, r) => [
        <Button
          key="edit"
          size="small"
          icon={<EditOutlined />}
          loading={editLoadingId === r.id}
          onClick={() => openEditModal(r)}
        >
          {lang === 'zh' ? '编辑' : 'Edit'}
        </Button>,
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

  const certColumns: ProColumns<AcmCertificate>[] = [
    {
      title: lang === 'zh' ? '域名' : 'Domain',
      dataIndex: 'domain_name',
      render: (_, r) => {
        const extras = (r.subject_alternative_names || []).filter((d) => d !== r.domain_name);
        return (
          <Space direction="vertical" size={2}>
            <Typography.Text strong copyable>
              {r.domain_name}
            </Typography.Text>
            {extras.length > 0 && (
              <Space wrap size={4}>
                {extras.map((d) => (
                  <Tag key={d}>{d}</Tag>
                ))}
              </Space>
            )}
          </Space>
        );
      },
    },
    {
      title: lang === 'zh' ? '状态' : 'Status',
      dataIndex: 'status',
      render: (_, r) => certStatusTag(r.status, lang),
    },
    {
      title: lang === 'zh' ? '关联状态' : 'In Use',
      dataIndex: 'in_use',
      render: (_, r) =>
        r.in_use ? (
          <Tag color="blue">{lang === 'zh' ? `已绑定 (${r.in_use_by.length})` : `In Use (${r.in_use_by.length})`}</Tag>
        ) : (
          <Tag>{lang === 'zh' ? '空闲' : 'Unused'}</Tag>
        ),
    },
    {
      title: lang === 'zh' ? '到期时间' : 'Expires At',
      dataIndex: 'not_after',
      render: (_, r) => (r.not_after ? r.not_after.slice(0, 10) : '-'),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      valueType: 'option',
      width: 220,
      render: (_, r) => [
        <Button
          key="dns"
          size="small"
          icon={<SafetyCertificateOutlined />}
          onClick={() => setInspectCert(r)}
        >
          {lang === 'zh' ? 'DNS 验证 / 详情' : 'DNS / Details'}
        </Button>,
        <Popconfirm
          key="del"
          disabled={r.in_use}
          title={
            lang === 'zh'
              ? '确认删除该 ACM 证书？（已绑定分发的证书需先在分发中解绑）'
              : 'Delete this ACM certificate? (Unbind from distributions first)'
          }
          onConfirm={async () => {
            try {
              await api.deleteCloudFrontCert(r.arn);
              message.success(lang === 'zh' ? '证书已删除' : 'Certificate deleted');
              await fetchCerts(true);
            } catch (e: any) {
              message.error(e.message);
            }
          }}
        >
          <Button
            size="small"
            danger
            icon={<DeleteOutlined />}
            disabled={r.in_use}
          />
        </Popconfirm>,
      ],
    },
  ];

  const renderCertSelectorExtra = () => (
    <Space wrap size={8} style={{ marginTop: 4 }}>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {lang === 'zh'
          ? '仅显示 us-east-1 证书，待签发 (ISSUED) 后可选。'
          : 'CloudFront requires an ISSUED certificate in us-east-1.'}
      </Typography.Text>
      <Button
        type="link"
        size="small"
        style={{ padding: 0, height: 'auto' }}
        icon={<ReloadOutlined />}
        loading={certsLoading}
        onClick={() => fetchCerts(false)}
      >
        {lang === 'zh' ? '刷新证书' : 'Refresh Certs'}
      </Button>
      <Button
        type="link"
        size="small"
        style={{ padding: 0, height: 'auto' }}
        onClick={() => {
          setCreateOpen(false);
          setEditConfig(null);
          setActiveTab('certs');
        }}
      >
        {lang === 'zh' ? '去申请免费 SSL 证书 →' : 'Request Free SSL Cert →'}
      </Button>
    </Space>
  );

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
          <Tag color="blue">Global + ACM (us-east-1)</Tag>
        </Space>
      </ProCard>

      <ProCard
        bordered
        tabs={{
          activeKey: activeTab,
          onChange: (k) => setActiveTab(k as 'distributions' | 'certs'),
          items: [
            {
              key: 'distributions',
              label: lang === 'zh' ? '分发管理' : 'Distributions',
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  <Space wrap style={{ width: '100%' }}>
                    <Button type="primary" icon={<SearchOutlined />} loading={loading} onClick={fetchList}>
                      {lang === 'zh' ? '检查分发' : 'Check Distributions'}
                    </Button>

                    <Button
                      icon={<PlusOutlined />}
                      onClick={() => {
                        setCreateOpen(true);
                        if (certs.length === 0) {
                          fetchCerts(true);
                        }
                      }}
                    >
                      {lang === 'zh' ? '创建分发' : 'Create Distribution'}
                    </Button>
                  </Space>

                  {verifyNotice && (
                    <Alert
                      type="warning"
                      showIcon
                      closable
                      onClose={() => setVerifyNotice(false)}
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

                  {dnsGuide && dnsGuide.aliases.length > 0 && (
                    <Alert
                      type="info"
                      showIcon
                      closable
                      onClose={() => setDnsGuide(null)}
                      message={
                        lang === 'zh'
                          ? '自定义域名 DNS 解析引导（最后一步）'
                          : 'Custom Domain DNS Setup Guide (Final Step)'
                      }
                      description={
                        <Space direction="vertical" size={6} style={{ width: '100%' }}>
                          <Typography.Text>
                            {lang === 'zh'
                              ? '请前往您的域名 DNS 服务商（如 Cloudflare、阿里云 DNS、DNSPod 等），为以下每个自定义域名添加一条 CNAME 解析记录：'
                              : 'Add a CNAME record at your DNS provider for each custom domain below:'}
                          </Typography.Text>
                          {dnsGuide.aliases.map((alias) => (
                            <Space key={alias} wrap size={8}>
                              <Tag color="blue">CNAME</Tag>
                              <Typography.Text code copyable>
                                {alias}
                              </Typography.Text>
                              <Typography.Text type="secondary">→</Typography.Text>
                              <Typography.Text code copyable>
                                {dnsGuide.domain_name}
                              </Typography.Text>
                            </Space>
                          ))}
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {lang === 'zh'
                              ? '提示：若使用根域名（如 example.com），需使用支持 CNAME 扁平化（如 Cloudflare 关闭小黄云 / 灰云模式）或 AWS Route 53 Alias 记录的 DNS 服务商。'
                              : 'Tip: For apex/root domains (example.com), use a DNS provider supporting CNAME flattening (e.g. Cloudflare DNS-only) or Route 53 Alias.'}
                          </Typography.Text>
                        </Space>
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
                </Space>
              ),
            },
            {
              key: 'certs',
              label: (
                <Space size={6}>
                  <SafetyCertificateOutlined />
                  <span>{lang === 'zh' ? 'SSL 证书 (ACM · us-east-1)' : 'SSL Certs (ACM · us-east-1)'}</span>
                </Space>
              ),
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  <Alert
                    type="info"
                    showIcon
                    message={
                      lang === 'zh'
                        ? '为什么 CloudFront 自定义域名需要 us-east-1 的 ACM 证书？'
                        : 'Why CloudFront requires ACM certificates in us-east-1'
                    }
                    description={
                      lang === 'zh'
                        ? 'AWS CloudFront 强制要求自定义域名 (CNAME) 必须绑定位于美国东部 us-east-1 的免费 ACM SSL 证书。流程：① 在此点击「申请免费 SSL 证书」→ ② 复制生成的 CNAME 验证记录到你的 DNS 服务商 → ③ 约 1-5 分钟自动签发 (ISSUED) → ④ 创建或编辑分发时直接选中即可。'
                        : 'CloudFront requires an ISSUED ACM certificate in us-east-1 for custom domains. Request a free DNS-validated cert here, add the CNAME record at your DNS provider, wait 1-5 min for ISSUED, then attach it to your distribution.'
                    }
                  />

                  <Space wrap>
                    <Button
                      type="primary"
                      icon={<SearchOutlined />}
                      loading={certsLoading}
                      onClick={() => fetchCerts(false)}
                    >
                      {lang === 'zh' ? '检查证书列表' : 'Check Certificates'}
                    </Button>

                    <ModalForm
                      title={lang === 'zh' ? '申请免费 ACM SSL 证书 (us-east-1)' : 'Request Free ACM SSL Certificate (us-east-1)'}
                      modalProps={{ destroyOnClose: true }}
                      trigger={
                        <Button icon={<PlusOutlined />}>
                          {lang === 'zh' ? '申请免费 SSL 证书' : 'Request Free SSL Cert'}
                        </Button>
                      }
                      onFinish={async (vals: any) => {
                        try {
                          const sans = parseLines(vals.sans);
                          const res = await api.requestCloudFrontCert(vals.domain_name, sans);
                          message.success(
                            lang === 'zh'
                              ? '证书申请已提交，请按弹窗中的 CNAME 记录完成 DNS 验证'
                              : 'Certificate requested. Add the DNS CNAME record to validate.'
                          );
                          await fetchCerts(true);
                          if (res.certificate) {
                            setInspectCert(res.certificate);
                          }
                          return true;
                        } catch (e: any) {
                          message.error(e.message);
                          return false;
                        }
                      }}
                    >
                      <ProFormText
                        name="domain_name"
                        label={lang === 'zh' ? '主域名' : 'Primary Domain'}
                        placeholder="cdn.example.com 或 *.example.com"
                        rules={[{ required: true }]}
                        extra={
                          lang === 'zh'
                            ? '支持单域名（如 cdn.example.com）或泛域名（如 *.example.com），签发后免费自动续期'
                            : 'Supports single domain (cdn.example.com) or wildcard (*.example.com), auto-renewed for free'
                        }
                      />
                      <ProFormTextArea
                        name="sans"
                        label={lang === 'zh' ? '附加域名 SAN（可选，每行一个）' : 'Additional Domains / SANs (optional)'}
                        placeholder={'example.com\nwww.example.com'}
                        extra={
                          lang === 'zh'
                            ? '例如主域名填 *.example.com 时，可在附加域名填 example.com 一次覆盖根域名与全部子域名'
                            : 'E.g. add apex domain example.com alongside *.example.com'
                        }
                      />
                    </ModalForm>
                  </Space>

                  <ProTable<AcmCertificate>
                    rowKey="arn"
                    columns={certColumns}
                    dataSource={certs}
                    loading={certsLoading}
                    scroll={{ x: 'max-content' }}
                    search={false}
                    options={false}
                    pagination={false}
                    locale={{
                      emptyText: lang === 'zh' ? '点击「检查证书列表」加载 us-east-1 ACM 证书' : 'Click Check Certificates to load',
                    }}
                  />
                </Space>
              ),
            },
          ],
        }}
      />

      {/* Create Distribution Modal */}
      <ModalForm
        open={createOpen}
        onOpenChange={setCreateOpen}
        title={lang === 'zh' ? '创建 CloudFront 分发' : 'Create CloudFront Distribution'}
        modalProps={{ destroyOnClose: true, width: 640 }}
        initialValues={{
          origin_protocol_policy: 'http-only',
          viewer_protocol_policy: 'redirect-to-https',
          price_class: 'PriceClass_All',
          origin_http_port: 80,
          origin_https_port: 443,
          forward_host_header: false,
        }}
        onFinish={async (vals: any) => {
          try {
            const aliases = parseLines(vals.aliases_text);
            const res = await api.createCloudFront({
              origin_domain: vals.origin_domain,
              origin_protocol_policy: vals.origin_protocol_policy,
              viewer_protocol_policy: vals.viewer_protocol_policy,
              price_class: vals.price_class,
              comment: vals.comment || '',
              aliases,
              acm_certificate_arn: vals.acm_certificate_arn || null,
              origin_http_port: Number(vals.origin_http_port || 80),
              origin_https_port: Number(vals.origin_https_port || 443),
              forward_host_header: Boolean(vals.forward_host_header),
            });
            setVerifyNotice(false);
            message.success(
              lang === 'zh'
                ? `已创建分发 ${res.id} (${res.domain_name})`
                : `Created ${res.id} (${res.domain_name})`
            );
            if (aliases.length > 0 && res.domain_name) {
              setDnsGuide({ domain_name: res.domain_name, aliases });
            }
            setCreateOpen(false);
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
          placeholder="ec2-x-x-x-x.us-east-2.compute.amazonaws.com"
          rules={[{ required: true }]}
          extra={
            lang === 'zh'
              ? '需填写域名而非纯 IP（EC2 可填公网 DNS 如 ec2-x-x-x-x.us-east-2.compute.amazonaws.com；会自动去除 http(s)://）'
              : 'Must be a DNS hostname, not a bare IP (e.g. EC2 public DNS; leading http(s):// is stripped automatically)'
          }
        />
        <ProFormGroup>
          <ProFormDigit
            name="origin_http_port"
            label={lang === 'zh' ? '回源 HTTP 端口' : 'Origin HTTP Port'}
            min={1}
            max={65535}
            fieldProps={{ precision: 0 }}
            width="xs"
          />
          <ProFormDigit
            name="origin_https_port"
            label={lang === 'zh' ? '回源 HTTPS 端口' : 'Origin HTTPS Port'}
            min={1}
            max={65535}
            fieldProps={{ precision: 0 }}
            width="xs"
          />
          <ProFormSwitch
            name="forward_host_header"
            label={lang === 'zh' ? '回源转发 Host 头' : 'Forward Host Header'}
            tooltip={
              lang === 'zh'
                ? '源站 Nginx/Caddy 按自定义域名配置了虚拟主机 (server_name) 时建议开启'
                : 'Enable if your origin web server routes traffic based on the custom Host header'
            }
          />
        </ProFormGroup>

        <ProFormTextArea
          name="aliases_text"
          label={lang === 'zh' ? '自定义域名 / CNAME（可选，每行一个）' : 'Custom Domains / Aliases (optional)'}
          placeholder="cdn.example.com"
          fieldProps={{ rows: 2 }}
          extra={
            lang === 'zh'
              ? '留空则仅使用 AWS 默认 *.cloudfront.net 域名；若填写自有域名，必须在下方选择已签发的 us-east-1 ACM 证书'
              : 'Leave empty to use default *.cloudfront.net only; custom domains require an ISSUED us-east-1 ACM certificate below'
          }
        />
        <ProFormSelect
          name="acm_certificate_arn"
          label={lang === 'zh' ? 'SSL 证书 (ACM · us-east-1)' : 'SSL Certificate (ACM · us-east-1)'}
          placeholder={lang === 'zh' ? '仅配置自定义域名时需选择' : 'Required when using custom domains'}
          allowClear
          showSearch
          options={certOptions}
          extra={renderCertSelectorExtra()}
        />

        <ProFormGroup>
          <ProFormSelect
            name="origin_protocol_policy"
            label={lang === 'zh' ? '回源协议策略' : 'Origin Protocol Policy'}
            width="sm"
            extra={
              lang === 'zh'
                ? '纯 HTTP 源站（未配 HTTPS）选 HTTP Only'
                : 'Choose HTTP Only if origin serves HTTP only'
            }
            options={[
              { label: 'HTTP Only', value: 'http-only' },
              { label: 'HTTPS Only', value: 'https-only' },
              { label: 'Match Viewer (跟随访客)', value: 'match-viewer' },
            ]}
          />
          <ProFormSelect
            name="viewer_protocol_policy"
            label={lang === 'zh' ? '访客访问协议' : 'Viewer Protocol Policy'}
            width="sm"
            options={[
              { label: 'Redirect HTTP to HTTPS', value: 'redirect-to-https' },
              { label: 'HTTPS Only', value: 'https-only' },
              { label: 'HTTP and HTTPS', value: 'allow-all' },
            ]}
          />
        </ProFormGroup>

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

      {/* Edit Distribution Modal */}
      <ModalForm
        open={Boolean(editConfig)}
        onOpenChange={(open) => !open && setEditConfig(null)}
        title={
          editConfig
            ? lang === 'zh'
              ? `编辑分发配置 (${editConfig.id})`
              : `Edit Distribution (${editConfig.id})`
            : ''
        }
        modalProps={{ destroyOnClose: true, width: 640 }}
        initialValues={
          editConfig
            ? {
                origin_domain: editConfig.origin_domain,
                origin_http_port: editConfig.origin_http_port,
                origin_https_port: editConfig.origin_https_port,
                origin_protocol_policy: editConfig.origin_protocol_policy,
                viewer_protocol_policy: editConfig.viewer_protocol_policy,
                price_class: editConfig.price_class,
                comment: editConfig.comment,
                aliases_text: (editConfig.aliases || []).join('\n'),
                acm_certificate_arn: editConfig.acm_certificate_arn || undefined,
                forward_host_header: editConfig.forward_host_header,
              }
            : undefined
        }
        onFinish={async (vals: any) => {
          if (!editConfig) return false;
          try {
            const aliases = parseLines(vals.aliases_text);
            await api.updateCloudFront({
              id: editConfig.id,
              origin_domain: vals.origin_domain,
              origin_http_port: editConfig.has_custom_origin ? Number(vals.origin_http_port || 80) : undefined,
              origin_https_port: editConfig.has_custom_origin ? Number(vals.origin_https_port || 443) : undefined,
              origin_protocol_policy: editConfig.has_custom_origin ? vals.origin_protocol_policy : undefined,
              viewer_protocol_policy: vals.viewer_protocol_policy,
              price_class: vals.price_class,
              comment: vals.comment ?? '',
              aliases,
              acm_certificate_arn: vals.acm_certificate_arn || '',
              forward_host_header: editConfig.has_forwarded_values ? Boolean(vals.forward_host_header) : undefined,
            });
            message.success(lang === 'zh' ? '分发配置已更新（正在全球部署）' : 'Distribution updated (deploying)');
            if (aliases.length > 0) {
              setDnsGuide({ domain_name: editConfig.domain_name, aliases });
            }
            setEditConfig(null);
            await fetchList();
            return true;
          } catch (e: any) {
            message.error(e.message);
            return false;
          }
        }}
      >
        <ProFormText
          name="origin_domain"
          label={lang === 'zh' ? '源站域名 (Origin Domain)' : 'Origin Domain'}
          rules={[{ required: true }]}
        />
        {editConfig?.has_custom_origin && (
          <ProFormGroup>
            <ProFormDigit
              name="origin_http_port"
              label={lang === 'zh' ? '回源 HTTP 端口' : 'Origin HTTP Port'}
              min={1}
              max={65535}
              fieldProps={{ precision: 0 }}
              width="xs"
            />
            <ProFormDigit
              name="origin_https_port"
              label={lang === 'zh' ? '回源 HTTPS 端口' : 'Origin HTTPS Port'}
              min={1}
              max={65535}
              fieldProps={{ precision: 0 }}
              width="xs"
            />
            {editConfig?.has_forwarded_values && (
              <ProFormSwitch
                name="forward_host_header"
                label={lang === 'zh' ? '回源转发 Host 头' : 'Forward Host Header'}
              />
            )}
          </ProFormGroup>
        )}
        <ProFormTextArea
          name="aliases_text"
          label={lang === 'zh' ? '自定义域名 / CNAME（每行一个，清空即解绑）' : 'Custom Domains / Aliases'}
          placeholder="cdn.example.com"
          fieldProps={{ rows: 2 }}
        />
        <ProFormSelect
          name="acm_certificate_arn"
          label={lang === 'zh' ? 'SSL 证书 (ACM · us-east-1)' : 'SSL Certificate (ACM · us-east-1)'}
          placeholder={lang === 'zh' ? '清空即切回 CloudFront 默认证书' : 'Clear to use default certificate'}
          allowClear
          showSearch
          options={certOptions}
          extra={renderCertSelectorExtra()}
        />
        <ProFormGroup>
          {editConfig?.has_custom_origin && (
            <ProFormSelect
              name="origin_protocol_policy"
              label={lang === 'zh' ? '回源协议策略' : 'Origin Protocol Policy'}
              width="sm"
              options={[
                { label: 'HTTP Only', value: 'http-only' },
                { label: 'HTTPS Only', value: 'https-only' },
                { label: 'Match Viewer (跟随访客)', value: 'match-viewer' },
              ]}
            />
          )}
          <ProFormSelect
            name="viewer_protocol_policy"
            label={lang === 'zh' ? '访客访问协议' : 'Viewer Protocol Policy'}
            width="sm"
            options={[
              { label: 'Redirect HTTP to HTTPS', value: 'redirect-to-https' },
              { label: 'HTTPS Only', value: 'https-only' },
              { label: 'HTTP and HTTPS', value: 'allow-all' },
            ]}
          />
        </ProFormGroup>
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

      {/* Invalidation Modal */}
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

      {/* ACM Certificate DNS Validation Detail Modal */}
      <Modal
        open={Boolean(inspectCert)}
        onCancel={() => setInspectCert(null)}
        width={680}
        title={
          inspectCert
            ? lang === 'zh'
              ? `ACM SSL 证书详情 — ${inspectCert.domain_name}`
              : `ACM SSL Certificate — ${inspectCert.domain_name}`
            : ''
        }
        footer={[
          <Button
            key="refresh"
            icon={<ReloadOutlined />}
            loading={certsLoading}
            onClick={() => fetchCerts(false)}
          >
            {lang === 'zh' ? '刷新验证状态' : 'Refresh Status'}
          </Button>,
          <Button key="close" type="primary" onClick={() => setInspectCert(null)}>
            {lang === 'zh' ? '关闭' : 'Close'}
          </Button>,
        ]}
      >
        {inspectCert && (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Descriptions bordered size="small" column={1}>
              <Descriptions.Item label={lang === 'zh' ? '证书状态' : 'Status'}>
                {certStatusTag(inspectCert.status, lang)}
              </Descriptions.Item>
              <Descriptions.Item label="ARN">
                <Typography.Text copyable code>
                  {inspectCert.arn}
                </Typography.Text>
              </Descriptions.Item>
              <Descriptions.Item label={lang === 'zh' ? '覆盖域名' : 'Domains'}>
                <Space wrap size={4}>
                  {Array.from(
                    new Set([inspectCert.domain_name, ...(inspectCert.subject_alternative_names || [])])
                  ).map((d) => (
                    <Tag key={d}>{d}</Tag>
                  ))}
                </Space>
              </Descriptions.Item>
            </Descriptions>

            {inspectCert.status === 'PENDING_VALIDATION' && (
              <Alert
                type="warning"
                showIcon
                message={
                  lang === 'zh'
                    ? '请添加以下 DNS CNAME 验证记录（添加后通常 1-5 分钟自动签发）'
                    : 'Add the DNS CNAME record(s) below to complete validation'
                }
                description={
                  lang === 'zh'
                    ? '若在 Cloudflare 添加，请务必关闭代理（设为「仅 DNS / 灰云」）；注意部分 DNS 服务商会自动补全主域名后缀，填写主机记录时请勿重复主域名。'
                    : 'On Cloudflare, set Proxy Status to DNS Only (grey cloud).'
                }
              />
            )}

            {(inspectCert.validations || []).length > 0 ? (
              inspectCert.validations.map((v, idx) => (
                <Descriptions
                  key={`${v.domain_name}-${idx}`}
                  bordered
                  size="small"
                  column={1}
                  title={
                    <Space size={8}>
                      <span>{v.domain_name}</span>
                      <Tag color={v.validation_status === 'SUCCESS' ? 'green' : 'orange'}>
                        {v.validation_status || 'PENDING'}
                      </Tag>
                    </Space>
                  }
                >
                  <Descriptions.Item label={lang === 'zh' ? '记录类型 (Type)' : 'Record Type'}>
                    <Tag color="blue">{v.record_type || 'CNAME'}</Tag>
                  </Descriptions.Item>
                  <Descriptions.Item label={lang === 'zh' ? '记录名称 (CNAME Name)' : 'CNAME Name'}>
                    {v.record_name ? (
                      <Typography.Text copyable code>
                        {v.record_name}
                      </Typography.Text>
                    ) : (
                      <Typography.Text type="secondary">
                        {lang === 'zh' ? 'AWS 正在生成验证记录，请稍候点击下方「刷新验证状态」' : 'Generating... click Refresh Status'}
                      </Typography.Text>
                    )}
                  </Descriptions.Item>
                  <Descriptions.Item label={lang === 'zh' ? '记录值 (CNAME Value)' : 'CNAME Value'}>
                    {v.record_value ? (
                      <Typography.Text copyable code>
                        {v.record_value}
                      </Typography.Text>
                    ) : (
                      '-'
                    )}
                  </Descriptions.Item>
                </Descriptions>
              ))
            ) : (
              <Typography.Text type="secondary">
                {lang === 'zh' ? '暂无 DNS 验证记录，请点击「刷新验证状态」重新获取。' : 'No validation records yet.'}
              </Typography.Text>
            )}
          </Space>
        )}
      </Modal>
    </Space>
  );
};
