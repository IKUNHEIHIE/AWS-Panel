import React, { useEffect, useMemo, useState } from 'react';
import {
  DeleteOutlined,
  DownloadOutlined,
  GlobalOutlined,
  KeyOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  SearchOutlined,
  UnlockOutlined,
  UserOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProCard,
  ProDescriptions,
  ProForm,
  ProFormDigit,
  ProFormSelect,
  ProFormText,
  ProFormTextArea,
  ProTable,
} from '@ant-design/pro-components';
import type { ProColumns } from '@ant-design/pro-components';
import { Alert, App, Badge, Button, Modal, Popconfirm, Select, Space, Tag, Tooltip, Typography } from 'antd';
import { api } from '../api';
import { useFavoriteSelectProps, useRegionSelectProps } from '../regionFavorites';
import { readSession, writeSession } from '../storage';
import type { AccountSummary, RegionInfo } from '../types';

interface Props {
  lang: 'zh' | 'en';
  accountKey: string;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  switchingAccount: boolean;
  onSwitchAccount: (id: string) => Promise<AccountSummary | null>;
  regions: RegionInfo[];
  defaultRegion: string;
}

function generateLightsailPassword(len = 16): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const arr = new Uint32Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (x) => chars[x % chars.length]).join('');
}

export const LightsailPage: React.FC<Props> = ({
  lang,
  accountKey,
  accounts,
  activeAccount,
  switchingAccount,
  onSwitchAccount,
  regions,
  defaultRegion,
}) => {
  const { message } = App.useApp();
  const lsRegions = regions.filter((r) => r.lightsail);
  const initialRegion = lsRegions.some((r) => r.code === defaultRegion)
    ? defaultRegion
    : 'ap-southeast-1';

  const cacheKey = `awspanel_ls_${accountKey}`;
  const cached = readSession<{ region: string; instances: any[]; staticIps: any[] }>(cacheKey, {
    region: initialRegion,
    instances: [],
    staticIps: [],
  });

  const [region, setRegionState] = useState(cached.region);
  const [loading, setLoading] = useState(false);
  const [instances, setInstances] = useState<any[]>(cached.instances);
  const [staticIps, setStaticIps] = useState<any[]>(cached.staticIps);

  useEffect(() => {
    const next = readSession<{ region: string; instances: any[]; staticIps: any[] }>(cacheKey, {
      region: initialRegion,
      instances: [],
      staticIps: [],
    });
    setRegionState(next.region);
    setInstances(next.instances);
    setStaticIps(next.staticIps);
  }, [cacheKey, initialRegion]);

  const setRegion = (r: string) => {
    setRegionState(r);
    writeSession(cacheKey, { region: r });
  };
  const [catalog, setCatalog] = useState<{
    blueprints: any[];
    bundles: any[];
    availability_zones: string[];
  } | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [portTarget, setPortTarget] = useState<string | null>(null);
  const [portLoading, setPortLoading] = useState(false);
  const [portStates, setPortStates] = useState<any[]>([]);
  const [lsFwForm] = ProForm.useForm();
  const [createForm] = ProForm.useForm();

  // Access / SSH Key / Password modal state
  const [accessOpen, setAccessOpen] = useState(false);
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessInfo, setAccessInfo] = useState<any>(null);

  const openAccessModal = async (instance: any) => {
    const isWin = String(instance.blueprintId || '').toLowerCase().includes('windows');
    setAccessOpen(true);
    setAccessLoading(true);
    setAccessInfo(null);
    try {
      const res = await api.getLightsailAccess(region, instance.name, isWin ? 'rdp' : 'ssh');
      setAccessInfo(res);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setAccessLoading(false);
    }
  };

  const downloadPem = (filename: string, content: string) => {
    const blob = new Blob([content], { type: 'application/x-pem-file' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const loadLightsailPorts = async (instanceName: string) => {
    setPortLoading(true);
    try {
      const res = await api.manageLightsailPorts({
        region,
        instance_name: instanceName,
        op: 'list',
      });
      setPortStates(res.port_states || []);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setPortLoading(false);
    }
  };

  const regionSelectProps = useRegionSelectProps(lsRegions, lang);

  const blueprintRawOptions = useMemo(
    () =>
      (catalog?.blueprints || []).map((b: any) => ({
        label: `${b.name} (${b.blueprintId}) - ${b.platform}`,
        value: String(b.blueprintId),
      })),
    [catalog]
  );
  const blueprintSelectProps = useFavoriteSelectProps(
    'lightsail_blueprints',
    blueprintRawOptions,
    lang,
    lang === 'zh' ? '其他镜像' : 'Other Blueprints'
  );

  const bundleRawOptions = useMemo(
    () =>
      (catalog?.bundles || []).map((b: any) => ({
        label: `${b.bundleId} — $${b.price}/mo (${b.cpuCount}C ${b.ramSizeInGb}G ${b.diskSizeInGb}GB, ${b.transferPerMonthInGb}GB Transfer)`,
        value: String(b.bundleId),
      })),
    [catalog]
  );
  const bundleSelectProps = useFavoriteSelectProps(
    'lightsail_bundles',
    bundleRawOptions,
    lang,
    lang === 'zh' ? '其他套餐' : 'Other Bundles'
  );

  const fetchInstances = async (targetRegion = region) => {
    setLoading(true);
    try {
      const res = await api.listLightsail(targetRegion);
      setInstances(res.instances || []);
      setStaticIps(res.static_ips || []);
      writeSession(cacheKey, {
        region: targetRegion,
        instances: res.instances || [],
        staticIps: res.static_ips || [],
      });
      message.success(
        lang === 'zh'
          ? `已加载 ${res.instances?.length || 0} 台 Lightsail 实例`
          : `Loaded ${res.instances?.length || 0} Lightsail instances`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setLoading(false);
    }
  };

  const ensureCatalog = async (targetRegion = region) => {
    setCatalogLoading(true);
    try {
      const res = await api.getLightsailCatalog(targetRegion);
      setCatalog(res);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setCatalogLoading(false);
    }
  };

  const doAction = async (name: string, action: 'start' | 'stop' | 'reboot' | 'delete') => {
    try {
      await api.lightsailAction(region, name, action);
      message.success(`${name}: ${action} OK`);
      await fetchInstances();
    } catch (e: any) {
      message.error(e.message);
    }
  };

  const findStaticIp = (instanceName: string) =>
    staticIps.find((s) => s.attachedTo === instanceName);

  const columns: ProColumns<any>[] = [
    {
      title: lang === 'zh' ? '实例名称' : 'Name',
      dataIndex: 'name',
      render: (_, r) => <Typography.Text strong>{r.name}</Typography.Text>,
    },
    {
      title: lang === 'zh' ? '状态' : 'State',
      dataIndex: ['state', 'name'],
      render: (_, r) => {
        const st = r.state?.name || 'unknown';
        const status = st === 'running' ? 'success' : st === 'stopped' ? 'error' : 'processing';
        return <Badge status={status} text={st} />;
      },
    },
    {
      title: lang === 'zh' ? '系统镜像' : 'Blueprint',
      dataIndex: 'blueprintName',
      render: (_, r) => <Tag>{r.blueprintName || r.blueprintId}</Tag>,
    },
    {
      title: lang === 'zh' ? '配置套餐' : 'Bundle',
      render: (_, r) => (
        <Space>
          <Tag color="blue">{r.bundleId}</Tag>
          <Typography.Text type="secondary">
            {r.hardware?.cpuCount}C / {r.hardware?.ramSizeInGb}G
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4',
      dataIndex: 'publicIpAddress',
      render: (_, r) => {
        const sip = findStaticIp(r.name);
        return (
          <Space>
            {r.publicIpAddress ? (
              <Typography.Text copyable code>
                {r.publicIpAddress}
              </Typography.Text>
            ) : (
              '-'
            )}
            {sip && <Tag color="gold">Static</Tag>}
          </Space>
        );
      },
    },
    {
      title: 'IPv6',
      render: (_, r) =>
        r.ipv6Addresses?.length ? (
          <Typography.Text copyable code>
            {r.ipv6Addresses[0]}
          </Typography.Text>
        ) : (
          '-'
        ),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      valueType: 'option',
      width: 320,
      render: (_, r) => {
        const sip = findStaticIp(r.name);
        return [
          <Button
            key="start"
            size="small"
            icon={<PlayCircleOutlined />}
            onClick={() => doAction(r.name, 'start')}
          />,
          <Button
            key="stop"
            size="small"
            icon={<PoweroffOutlined />}
            onClick={() => doAction(r.name, 'stop')}
          />,
          <Button
            key="reboot"
            size="small"
            icon={<ReloadOutlined />}
            onClick={() => doAction(r.name, 'reboot')}
          />,
          <Button
            key="sip"
            size="small"
            icon={<GlobalOutlined />}
            onClick={async () => {
              try {
                if (sip) {
                  await api.lightsailStaticIp({
                    region,
                    instance_name: r.name,
                    op: 'detach_release',
                    static_ip_name: sip.name,
                  });
                  message.success(lang === 'zh' ? '已解绑并释放静态 IP' : 'Static IP released');
                } else {
                  await api.lightsailStaticIp({
                    region,
                    instance_name: r.name,
                    op: 'attach_new',
                  });
                  message.success(lang === 'zh' ? '已分配并绑定静态 IP' : 'Static IP attached');
                }
                await fetchInstances();
              } catch (e: any) {
                message.error(e.message);
              }
            }}
          >
            {sip ? (lang === 'zh' ? '释放静态IP' : 'Release IP') : lang === 'zh' ? '绑定静态IP' : 'Static IP'}
          </Button>,
          <Button
            key="access"
            size="small"
            type="primary"
            ghost
            icon={<KeyOutlined />}
            onClick={() => openAccessModal(r)}
          >
            {lang === 'zh' ? '连接/密钥' : 'Connect'}
          </Button>,
          <Button
            key="ports"
            size="small"
            icon={<UnlockOutlined />}
            onClick={() => {
              setPortTarget(r.name);
              loadLightsailPorts(r.name);
            }}
          >
            {lang === 'zh' ? '防火墙' : 'Firewall'}
          </Button>,
          <Popconfirm
            key="del"
            title={lang === 'zh' ? `确认删除实例 ${r.name}？` : `Delete ${r.name}?`}
            onConfirm={() => doAction(r.name, 'delete')}
          >
            <Button size="small" danger icon={<DeleteOutlined />} />
          </Popconfirm>,
        ];
      },
    },
  ];

  return (
    <ProCard title={lang === 'zh' ? '实例管理' : 'Instances'} bordered headerBordered>
      <Space wrap style={{ marginBottom: 16 }}>
        <Select
          {...regionSelectProps}
          value={region}
          onChange={(v) => {
            setRegion(v);
            setCatalog(null);
          }}
          style={{ width: 320 }}
        />
        <Button type="primary" icon={<SearchOutlined />} loading={loading} onClick={() => fetchInstances()}>
          {lang === 'zh' ? '检查实例' : 'Check Instances'}
        </Button>

        <ModalForm
          form={createForm}
          title={lang === 'zh' ? `启动 Lightsail 实例 (${region})` : `Launch Lightsail (${region})`}
          trigger={
            <Button icon={<PlusOutlined />} onClick={() => !catalog && ensureCatalog(region)}>
              {lang === 'zh' ? '创建实例' : 'Create Instance'}
            </Button>
          }
          modalProps={{ destroyOnClose: true }}
          initialValues={{
            ip_address_type: 'dualstack',
            root_password: generateLightsailPassword(16),
          }}
          onFinish={async (vals) => {
            try {
              await api.launchLightsail({ region, ...(vals as any) });
              message.success(
                lang === 'zh'
                  ? 'Lightsail 实例创建请求已提交（约 1 分钟后即可用 root + 密码或默认密钥登录）'
                  : 'Lightsail instance launching'
              );
              await fetchInstances();
              return true;
            } catch (e: any) {
              message.error(e.message);
              return false;
            }
          }}
        >
          {/* Target Account Confirmation & Quick Switch */}
          <ProCard bordered size="small" style={{ marginBottom: 16 }}>
            <Space
              wrap
              style={{ width: '100%', justifyContent: 'space-between', alignItems: 'center' }}
            >
              <Space size={6} wrap>
                <UserOutlined style={{ color: '#52c41a' }} />
                <Typography.Text strong>
                  {lang === 'zh' ? '目标 AWS 账户' : 'Target AWS Account'}
                </Typography.Text>
                {activeAccount && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {activeAccount.account_id
                      ? `[${activeAccount.account_id}]`
                      : activeAccount.access_key_preview}
                    {activeAccount.note ? ` · ${activeAccount.note}` : ''}
                  </Typography.Text>
                )}
              </Space>
              <Select
                size="small"
                showSearch
                loading={switchingAccount}
                value={activeAccount?.id}
                style={{ minWidth: 210 }}
                popupMatchSelectWidth={false}
                dropdownStyle={{ minWidth: 300 }}
                options={accounts.map((a) => ({
                  value: a.id,
                  label: a.name,
                  searchText: `${a.name} ${a.note || ''} ${a.access_key_preview} ${a.account_id || ''}`.toLowerCase(),
                  account: a,
                }))}
                filterOption={(input, option: any) =>
                  String(option?.searchText || '').includes(input.trim().toLowerCase())
                }
                optionRender={(option: any) => {
                  const a: AccountSummary | undefined = option.data?.account;
                  if (!a) return option.label;
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                      <Space size={6}>
                        <Typography.Text strong>{a.name}</Typography.Text>
                        <Tag style={{ margin: 0 }}>{a.default_region}</Tag>
                      </Space>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis>
                        {a.account_id ? `[${a.account_id}] ` : `${a.access_key_preview} `}
                        {a.note ? `· ${a.note}` : ''}
                      </Typography.Text>
                    </div>
                  );
                }}
                onChange={async (val) => {
                  const next = await onSwitchAccount(val);
                  if (next) {
                    const targetReg = lsRegions.some((r) => r.code === next.default_region)
                      ? next.default_region
                      : region;
                    setRegion(targetReg);
                    setCatalog(null);
                    createForm.setFieldValue('availability_zone', undefined);
                    ensureCatalog(targetReg);
                  }
                }}
              />
            </Space>
          </ProCard>

          <ProFormText
            name="instance_name"
            label={lang === 'zh' ? '实例名称' : 'Instance Name'}
            placeholder="lightsail-sg-01"
            rules={[{ required: true }]}
          />
          <ProFormSelect
            name="availability_zone"
            label={lang === 'zh' ? '可用区 (AZ)' : 'Availability Zone'}
            rules={[{ required: true }]}
            fieldProps={{ loading: catalogLoading }}
            options={(catalog?.availability_zones || [`${region}a`, `${region}b`, `${region}c`]).map(
              (az) => ({ label: az, value: az })
            )}
          />
          <ProFormSelect
            name="blueprint_id"
            label={lang === 'zh' ? '镜像 (Blueprint)' : 'Blueprint'}
            showSearch
            rules={[{ required: true }]}
            fieldProps={{
              loading: catalogLoading,
              options: blueprintSelectProps.options,
              filterOption: blueprintSelectProps.filterOption,
              optionRender: blueprintSelectProps.optionRender,
            }}
          />
          <ProFormSelect
            name="bundle_id"
            label={lang === 'zh' ? '套餐 (Bundle)' : 'Bundle'}
            showSearch
            rules={[{ required: true }]}
            fieldProps={{
              loading: catalogLoading,
              options: bundleSelectProps.options,
              filterOption: bundleSelectProps.filterOption,
              optionRender: bundleSelectProps.optionRender,
            }}
          />
          <ProFormText
            name="root_password"
            label={lang === 'zh' ? 'root / Administrator 登录密码（留空则仅用默认密钥）' : 'Root / Admin Password (Optional)'}
            extra={
              lang === 'zh'
                ? '填写后将通过开机脚本自动启用 Linux root 密码 SSH 登录（或设置 Windows Administrator 密码）。'
                : 'Auto-configures Linux root SSH password login or Windows Administrator password on boot.'
            }
            fieldProps={{
              addonAfter: (
                <Tooltip title={lang === 'zh' ? '生成随机密码' : 'Generate random password'}>
                  <Button
                    type="text"
                    size="small"
                    icon={<ReloadOutlined />}
                    onClick={() => createForm.setFieldValue('root_password', generateLightsailPassword(16))}
                  />
                </Tooltip>
              ),
            }}
          />
          <ProFormSelect
            name="ip_address_type"
            label={lang === 'zh' ? '网络模式' : 'IP Mode'}
            options={[
              { label: 'IPv4 + IPv6 Dualstack', value: 'dualstack' },
              { label: 'IPv4 Only', value: 'ipv4' },
            ]}
          />
          <ProFormTextArea
            name="user_data"
            label={lang === 'zh' ? '开机脚本 (可选)' : 'Launch Script (Optional)'}
            placeholder="#!/bin/bash"
          />
        </ModalForm>
      </Space>

      <ProTable
        rowKey="name"
        columns={columns}
        dataSource={instances}
        loading={loading}
        scroll={{ x: 'max-content' }}
        search={false}
        options={false}
        pagination={false}
        locale={{
          emptyText: lang === 'zh' ? '请选择区域并点击检查实例' : 'Select a region and click Check',
        }}
      />

      {/* Modal: Lightsail Connect / Download Default SSH Key / RDP Password */}
      <Modal
        open={accessOpen}
        onCancel={() => setAccessOpen(false)}
        footer={null}
        width={760}
        title={
          accessInfo
            ? lang === 'zh'
              ? `Lightsail 连接信息与密钥 (${accessInfo.instance_name})`
              : `Lightsail Connection & Key (${accessInfo.instance_name})`
            : lang === 'zh'
              ? '获取连接信息...'
              : 'Loading access details...'
        }
      >
        <ProCard loading={accessLoading} ghost>
          {accessInfo && (
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
              <ProDescriptions
                column={2}
                bordered
                dataSource={accessInfo}
                columns={[
                  { title: lang === 'zh' ? '公网 IP' : 'Public IP', dataIndex: 'ip_address', copyable: true },
                  { title: lang === 'zh' ? '默认用户名' : 'Username', dataIndex: 'username', copyable: true },
                  { title: lang === 'zh' ? '区域' : 'Region', dataIndex: 'region' },
                  { title: lang === 'zh' ? '协议' : 'Protocol', dataIndex: 'protocol' },
                ]}
              />

              {accessInfo.password && (
                <Alert
                  type="success"
                  showIcon
                  message={lang === 'zh' ? 'Windows Administrator 密码' : 'Windows Administrator Password'}
                  description={<Typography.Text copyable code>{accessInfo.password}</Typography.Text>}
                />
              )}

              {accessInfo.protocol === 'ssh' && (
                <>
                  {accessInfo.default_private_key_pem && (
                    <ProCard
                      bordered
                      title={lang === 'zh' ? '方式一：使用 Lightsail 区域默认私钥连接（推荐）' : 'Option 1: Connect with Default Key Pair'}
                      extra={
                        <Button
                          type="primary"
                          icon={<DownloadOutlined />}
                          onClick={() =>
                            downloadPem(accessInfo.pem_filename, accessInfo.default_private_key_pem)
                          }
                        >
                          {lang === 'zh' ? `下载私钥 (${accessInfo.pem_filename})` : `Download ${accessInfo.pem_filename}`}
                        </Button>
                      }
                    >
                      <Space direction="vertical" size={8} style={{ width: '100%' }}>
                        <Typography.Text type="secondary">
                          {lang === 'zh'
                            ? '下载私钥后，Linux/macOS 请先 chmod 600，Windows 可直接用 PowerShell / Xshell / FinalShell 导入该 .pem 文件登录：'
                            : 'After downloading the .pem key, connect via SSH:'}
                        </Typography.Text>
                        <Typography.Text copyable={{ text: accessInfo.ssh_command }} code>
                          {accessInfo.ssh_command}
                        </Typography.Text>
                      </Space>
                    </ProCard>
                  )}

                  <Alert
                    type="info"
                    showIcon
                    message={
                      lang === 'zh'
                        ? '如需将这台已创建的实例改为 root 密码登录，连上 SSH 后执行下方一键命令即可：'
                        : 'To enable root password SSH login on this existing instance, run after SSH login:'
                    }
                    description={
                      <Typography.Paragraph
                        copyable={{
                          text: `sudo bash -c 'echo "root:YourNewPass123!" | chpasswd && sed -i "s/^#\\?PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config && sed -i "s/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config && printf "PermitRootLogin yes\\nPasswordAuthentication yes\\n" > /etc/ssh/sshd_config.d/99-awspanel.conf && (systemctl restart sshd || systemctl restart ssh)'`,
                        }}
                        style={{ marginBottom: 0 }}
                      >
                        <code>
                          {`sudo bash -c 'echo "root:YourNewPass123!" | chpasswd && sed -i "s/^#\\?PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config && sed -i "s/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config && printf "PermitRootLogin yes\\nPasswordAuthentication yes\\n" > /etc/ssh/sshd_config.d/99-awspanel.conf && (systemctl restart sshd || systemctl restart ssh)'`}
                        </code>
                      </Typography.Paragraph>
                    }
                  />
                </>
              )}
            </Space>
          )}
        </ProCard>
      </Modal>

      <Modal
        open={Boolean(portTarget)}
        onCancel={() => setPortTarget(null)}
        footer={null}
        width={860}
        title={lang === 'zh' ? `Lightsail 防火墙管理 (${portTarget})` : `Lightsail Firewall (${portTarget})`}
      >
        {portTarget && (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
              <Space wrap>
                <Typography.Text type="secondary">
                  {lang === 'zh' ? '快捷放行：' : 'Quick Presets:'}
                </Typography.Text>
                {[
                  { label: '+ SSH (22)', port: 22, proto: 'tcp' },
                  { label: '+ HTTP (80)', port: 80, proto: 'tcp' },
                  { label: '+ HTTPS (443)', port: 443, proto: 'tcp' },
                  { label: '+ RDP (3389)', port: 3389, proto: 'tcp' },
                ].map((preset) => (
                  <Button
                    key={preset.port}
                    size="small"
                    loading={portLoading}
                    onClick={async () => {
                      setPortLoading(true);
                      try {
                        await api.manageLightsailPorts({
                          region,
                          instance_name: portTarget,
                          op: 'add_port',
                          from_port: preset.port,
                          to_port: preset.port,
                          protocol: preset.proto,
                          cidr: 'both',
                        });
                        message.success(`${preset.label} OK`);
                        await loadLightsailPorts(portTarget);
                      } catch (e: any) {
                        message.error(e.message);
                      } finally {
                        setPortLoading(false);
                      }
                    }}
                  >
                    {preset.label}
                  </Button>
                ))}
              </Space>

              <Space>
                <Button
                  icon={<ReloadOutlined />}
                  loading={portLoading}
                  onClick={() => loadLightsailPorts(portTarget)}
                >
                  {lang === 'zh' ? '刷新' : 'Refresh'}
                </Button>
                <Popconfirm
                  title={
                    lang === 'zh'
                      ? '一键放行该 Lightsail 实例的全部端口 (0-65535 ALL)？'
                      : 'Open all ports (0-65535 ALL)?'
                  }
                  onConfirm={async () => {
                    setPortLoading(true);
                    try {
                      await api.manageLightsailPorts({
                        region,
                        instance_name: portTarget,
                        op: 'open_all',
                      });
                      message.success(lang === 'zh' ? '已一键放行全部端口' : 'Opened all ports');
                      await loadLightsailPorts(portTarget);
                    } catch (e: any) {
                      message.error(e.message);
                    } finally {
                      setPortLoading(false);
                    }
                  }}
                >
                  <Button type="primary" danger loading={portLoading}>
                    {lang === 'zh' ? '一键放行全部端口' : 'Open All Ports'}
                  </Button>
                </Popconfirm>
              </Space>
            </Space>

            <ProCard bordered title={lang === 'zh' ? '追加放行固定端口 / 端口段（不覆盖已有规则）' : 'Add Port Rule'}>
              <ProForm
                form={lsFwForm}
                layout="inline"
                initialValues={{ protocol: 'tcp', from_port: 8080, to_port: 8080, cidr: 'both' }}
                submitter={{
                  searchConfig: { submitText: lang === 'zh' ? '添加规则' : 'Add Rule' },
                  resetButtonProps: { style: { display: 'none' } },
                  submitButtonProps: { loading: portLoading, icon: <PlusOutlined /> },
                }}
                onFinish={async (vals: any) => {
                  setPortLoading(true);
                  try {
                    await api.manageLightsailPorts({
                      region,
                      instance_name: portTarget,
                      op: 'add_port',
                      from_port: Number(vals.from_port),
                      to_port: Number(vals.to_port || vals.from_port),
                      protocol: vals.protocol,
                      cidr: vals.cidr || 'both',
                    });
                    message.success(lang === 'zh' ? '端口规则已添加' : 'Port rule added');
                    await loadLightsailPorts(portTarget);
                  } catch (e: any) {
                    message.error(e.message);
                  } finally {
                    setPortLoading(false);
                  }
                }}
              >
                <ProFormSelect
                  name="protocol"
                  label={lang === 'zh' ? '协议' : 'Proto'}
                  width="xs"
                  options={[
                    { label: 'TCP', value: 'tcp' },
                    { label: 'UDP', value: 'udp' },
                    { label: 'ALL', value: 'all' },
                    { label: 'ICMP', value: 'icmp' },
                  ]}
                />
                <ProFormDigit name="from_port" label={lang === 'zh' ? '起始端口' : 'From'} width="xs" min={0} max={65535} />
                <ProFormDigit name="to_port" label={lang === 'zh' ? '结束端口' : 'To'} width="xs" min={0} max={65535} />
                <ProFormText name="cidr" label={lang === 'zh' ? '来源' : 'CIDR'} width="sm" placeholder="both / 0.0.0.0/0 / IP" />
              </ProForm>
            </ProCard>

            <ProTable
              rowKey={(r: any) =>
                `${r.protocol}-${r.fromPort}-${r.toPort}-${(r.cidrs || []).join(',')}-${(r.ipv6Cidrs || []).join(',')}`
              }
              size="small"
              loading={portLoading}
              search={false}
              options={false}
              pagination={false}
              scroll={{ x: 'max-content' }}
              dataSource={portStates}
              columns={[
                {
                  title: lang === 'zh' ? '协议' : 'Protocol',
                  dataIndex: 'protocol',
                  width: 90,
                  render: (_, r: any) => (
                    <Tag color={r.protocol === 'all' ? 'volcano' : 'blue'}>
                      {String(r.protocol || '').toUpperCase()}
                    </Tag>
                  ),
                },
                {
                  title: lang === 'zh' ? '端口范围' : 'Port Range',
                  width: 130,
                  render: (_, r: any) =>
                    r.fromPort === r.toPort ? (
                      <Tag>{r.fromPort}</Tag>
                    ) : (
                      <Tag>{`${r.fromPort} - ${r.toPort}`}</Tag>
                    ),
                },
                {
                  title: 'IPv4 CIDR',
                  render: (_, r: any) =>
                    r.cidrs?.length ? r.cidrs.map((c: string) => <Tag key={c}>{c}</Tag>) : '-',
                },
                {
                  title: 'IPv6 CIDR',
                  render: (_, r: any) =>
                    r.ipv6Cidrs?.length
                      ? r.ipv6Cidrs.map((c: string) => (
                          <Tag color="purple" key={c}>
                            {c}
                          </Tag>
                        ))
                      : '-',
                },
                {
                  title: lang === 'zh' ? '操作' : 'Action',
                  valueType: 'option',
                  width: 80,
                  render: (_, r: any) => [
                    <Popconfirm
                      key="del"
                      title={lang === 'zh' ? '确认关闭该端口规则？' : 'Close this port rule?'}
                      onConfirm={async () => {
                        setPortLoading(true);
                        try {
                          await api.manageLightsailPorts({
                            region,
                            instance_name: portTarget,
                            op: 'close_port',
                            from_port: r.fromPort,
                            to_port: r.toPort,
                            protocol: r.protocol,
                          });
                          message.success(lang === 'zh' ? '端口规则已关闭' : 'Port rule closed');
                          await loadLightsailPorts(portTarget);
                        } catch (e: any) {
                          message.error(e.message);
                        } finally {
                          setPortLoading(false);
                        }
                      }}
                    >
                      <Button size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>,
                  ],
                },
              ]}
            />
          </Space>
        )}
      </Modal>
    </ProCard>
  );
};
