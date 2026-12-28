import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Col,
  Collapse,
  Descriptions,
  Drawer,
  Form,
  Input,
  InputNumber,
  Radio,
  Row,
  Select,
  Space,
  Switch,
  Typography,
} from 'antd';
import { azure, type Scope, type Catalog, type Size, type Launch, type Progress } from '../../azure';
import { ApiError } from '../../api';
import { writeSession } from '../../storage';
import { freeDisk, launchDefaults, preferredSize, supportsFreePreset } from './launchDefaults';

interface Props {
  zh: boolean;
  scope: Scope;
  context: string;
  defaultRegion: string;
  freeTierEnd?: string | null;
  jobKey: string;
  onClose: () => void;
  onCreated: (result: Progress & { name: string; group: string; withIp: boolean }) => void;
}
type Fields = Launch & { auth: 'ssh' | 'password'; publicIP: boolean };
const imageLabels: Record<string, string> = {
  ubuntu24: 'Ubuntu 24.04 LTS',
  ubuntu22: 'Ubuntu 22.04 LTS',
  debian12: 'Debian 12',
};
const required = [{ required: true }];
export default function LaunchDrawer({
  zh,
  scope,
  context,
  defaultRegion,
  freeTierEnd,
  jobKey,
  onClose,
  onCreated,
}: Props) {
  const [form] = Form.useForm<Fields>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [sizes, setSizes] = useState<Size[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [review, setReview] = useState<Launch>();
  const [hourly, setHourly] = useState<number | null>();
  useEffect(() => {
    if (!review) return;
    let active = true;
    setHourly(undefined);
    azure
      .price(scope, review.region, review.size, review.spot)
      .then((result) => {
        if (active) setHourly(result.hourly ?? null);
      })
      .catch(() => {
        if (active) setHourly(null);
      });
    return () => {
      active = false;
    };
  }, [review, scope]);
  const [reload, setReload] = useState(0);
  const region = Form.useWatch('region', form);
  const size = Form.useWatch('size', form);
  const auth = Form.useWatch('auth', form);
  const publicIP = Form.useWatch('publicIP', form);
  const spot = Form.useWatch('spot', form);
  const disk = Form.useWatch('disk', form);
  const capacity = Form.useWatch('disk_gb', form);
  const sku = sizes.find((s) => s.name === size);
  const freeActive = !!freeTierEnd && Date.parse(freeTierEnd) > Date.now();
  const p6 = disk === freeDisk.disk && capacity === freeDisk.disk_gb;
  const preset = sku && supportsFreePreset(sku);
  const matchesOffer = freeActive && !spot && p6 && !publicIP;
  const arm = sku?.arch.toLowerCase() === 'arm64';
  function freeServiceNotice() {
    if (!preset) return;
    if (!freeActive)
      return zh
        ? '免费期已结束或尚未确认，计算和系统盘可能计费。'
        : 'Free period expired or unverified. Compute and disk charges may apply.';
    if (!matchesOffer) {
      const extras = [
        spot && 'Spot',
        !p6 && (zh ? '非 P6 系统盘' : 'non-P6 OS disk'),
        publicIP && (zh ? '公网 IPv4' : 'public IPv4'),
      ].filter(Boolean);
      return zh
        ? extras.join('、') + ' 可能单独计费。请核对 Azure 门户中的剩余额度。'
        : 'Check Azure allowances. Extra charges may apply for ' + extras.join(', ') + '.';
    }
    return zh
      ? '符合 12 个月免费服务的机型和系统盘规格。请在 Azure 门户核对剩余时数和 P6 磁盘额度。'
      : 'Size and disk match the 12-month offer. Check remaining VM hours and P6 allowance in Azure.';
  }
  const notice = freeServiceNotice();
  const disks = [
    { value: 'StandardSSD_LRS', label: zh ? '标准 SSD' : 'Standard SSD' },
    { value: 'Standard_LRS', label: zh ? '标准 HDD' : 'Standard HDD' },
    { value: 'Premium_LRS', label: zh ? '高级 SSD' : 'Premium SSD', disabled: !sku?.premium },
  ];
  useEffect(() => {
    let active = true;
    azure
      .catalog(scope)
      .then((data) => {
        if (!active) return;
        setCatalog(data);
        if (!data.regions.some((r) => r.value === form.getFieldValue('region')))
          form.setFieldValue('region', undefined);
        if (data.groups.length === 1) form.setFieldValue('group', data.groups[0]);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [scope, defaultRegion, form, reload]);
  useEffect(() => {
    if (!region || !catalog) {
      setSizes([]);
      setLoading(false);
      return;
    }
    let active = true;
    setSizes([]);
    setLoading(true);
    setError('');
    azure
      .sizes(scope, region)
      .then((data) => {
        if (!active) return;
        const current = form.getFieldValue('size');
        if (!current || !data.some((s) => s.name === current)) {
          form.setFieldValue('size', preferredSize(data)?.name);
        }
        setSizes(
          data.sort(
            (a, b) =>
              Number(supportsFreePreset(b)) - Number(supportsFreePreset(a)) ||
              Number(a.cpu) - Number(b.cpu) ||
              Number(a.memory) - Number(b.memory) ||
              a.name.localeCompare(b.name)
          )
        );
        if (!data.length) setError(zh ? '当前区域没有可用规格' : 'No sizes available in this region');
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [region, scope, catalog, form]);
  function check(values: Fields) {
    if (!sku || loading) return;
    setError('');
    const { auth, publicIP, ssh_source, ssh_key, password, ...data } = values;
    setReview({
      ...data,
      spot: !!values.spot,
      image: values.image + (arm ? '-arm' : ''),
      ...(auth === 'ssh' ? { ssh_key: ssh_key?.trim() } : { password }),
      ...(publicIP ? { ssh_source: ssh_source?.trim() } : {}),
    });
  }
  async function create() {
    if (!review || saving) return;
    setSaving(true);
    setError('');
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('');
    const pending = {
      name: review.name,
      group: review.group,
      withIp: !!review.ssh_source,
      deployment: 'awspanel-' + id,
      state: 'Unknown',
    };
    writeSession(jobKey, { job: pending });
    try {
      const p = await azure.create(scope, review, id);
      onCreated({ ...pending, ...p });
    } catch (e: any) {
      if (!(e instanceof ApiError) || e.status >= 500 || e.status === 408) {
        onCreated(pending);
        return;
      }
      writeSession(jobKey, { job: null });
      setError(e.message);
      setSaving(false);
    }
  }
  return (
    <Drawer
      open
      title={
        review
          ? zh
            ? '确认创建配置'
            : 'Review deployment'
          : zh
            ? '创建 Azure 虚拟机'
            : 'Create Azure VM'
      }
      width={620}
      onClose={onClose}
      maskClosable={false}
      closable={!saving}
      keyboard={!saving}
      footer={
        <Space wrap style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button
            disabled={saving}
            onClick={() => (review ? (setReview(undefined), setError('')) : onClose())}
          >
            {review ? (zh ? '上一步' : 'Back') : zh ? '取消' : 'Cancel'}
          </Button>
          {review ? (
            <Button key="submit" type="primary" loading={saving} onClick={create}>
              {zh ? '确认创建' : 'Confirm creation'}
            </Button>
          ) : (
            <Button
              key="review"
              type="primary"
              disabled={!sku || loading || !catalog?.groups.length}
              onClick={() => form.submit()}
            >
              {zh ? '检查配置' : 'Review'}
            </Button>
          )}
        </Space>
      }
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Alert showIcon type="info" message={context} />
        {error && (
          <Alert
            showIcon
            type="error"
            message={error}
            action={
              !review ? (
                <Button
                  onClick={() => {
                    setError('');
                    setReload((n) => n + 1);
                  }}
                >
                  {zh ? '重试' : 'Retry'}
                </Button>
              ) : undefined
            }
          />
        )}
        {catalog && !catalog.groups.length && (
          <Alert
            type="warning"
            message={
              zh
                ? '请先在 Azure 中创建资源组或检查访问权限。'
                : 'Create a resource group in Azure or check access first.'
            }
          />
        )}
        <Form
          layout="vertical"
          form={form}
          autoComplete="off"
          style={{ display: review ? 'none' : undefined }}
          onFinish={check}
          initialValues={{
            region: defaultRegion,
            username: 'azureuser',
            auth: 'ssh',
            publicIP: false,
            ...launchDefaults(),
          }}
        >
          <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item
                label={zh ? '虚拟机名称' : 'VM name'}
                name="name"
                rules={[
                  {
                    required: true,
                    pattern: /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/,
                    message: zh
                      ? '使用 1–63 位字母、数字或中间短横线'
                      : 'Use 1–63 letters, numbers or internal hyphens',
                  },
                ]}
              >
                <Input placeholder="web-01" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item label={zh ? '资源组' : 'Resource group'} name="group" rules={required}>
                <Select
                  loading={!catalog}
                  showSearch
                  options={catalog?.groups.map((value) => ({ value, label: value }))}
                />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item label={zh ? '区域' : 'Region'} name="region" rules={required}>
                <Select
                  showSearch
                  loading={!catalog}
                  optionFilterProp="label"
                  options={catalog?.regions.map((r) => ({ ...r, label: r.label + ' · ' + r.value }))}
                  onChange={() => form.setFieldsValue({ size: undefined, ...launchDefaults() })}
                />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item label={zh ? '系统镜像' : 'Image'} name="image" rules={required}>
                <Select
                  options={Object.entries(imageLabels)
                    .filter(([k]) => !arm || k !== 'debian12')
                    .map(([value, label]) => ({ value, label: label + (arm ? ' · Arm64' : ' · x64') }))}
                />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item label={zh ? '实例规格' : 'VM size'} name="size" rules={required} extra={notice}>
            <Select
              showSearch
              optionFilterProp="label"
              loading={loading}
              disabled={loading || !sizes.length}
              placeholder={
                loading
                  ? zh
                    ? '正在查询当前订阅的规格…'
                    : 'Loading sizes…'
                  : zh
                    ? '搜索规格，例如 B2ats'
                    : 'Search sizes, e.g. B2ats'
              }
              onChange={(name) => form.setFieldsValue(launchDefaults(sizes.find((s) => s.name === name)))}
              options={sizes.map((s) => ({
                value: s.name,
                label:
                  s.name +
                  ' · ' +
                  s.cpu +
                  ' vCPU / ' +
                  s.memory +
                  ' GiB · ' +
                  s.arch +
                  (freeActive && supportsFreePreset(s)
                    ? (zh ? ' · 免费服务候选' : ' · Free tier candidate')
                    : ''),
              }))}
            />
          </Form.Item>
          {!loading && sizes.length > 0 && !sku && (
            <Alert
              style={{ marginBottom: 16 }}
              type="warning"
              showIcon
              message={
                zh
                  ? '当前区域没有可搭配 P6 的 B2ats v2 或 B2pts v2。请切换区域，或手动选择其他计费规格。'
                  : 'No B2ats v2 or B2pts v2 with P6 support here. Change regions or choose a paid size.'
              }
            />
          )}
          <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item
                name="username"
                label={zh ? '管理员用户名' : 'Admin username'}
                rules={[{ required: true, pattern: /^[a-z][a-z0-9_-]{0,31}$/ }]}
              >
                <Input autoComplete="off" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item name="auth" label={zh ? '登录方式' : 'Authentication'}>
                <Radio.Group
                  optionType="button"
                  buttonStyle="solid"
                  options={[
                    { label: zh ? 'SSH 公钥' : 'SSH key', value: 'ssh' },
                    { label: zh ? '密码' : 'Password', value: 'password' },
                  ]}
                />
              </Form.Item>
            </Col>
          </Row>
          {auth === 'password' ? (
            <Form.Item
              name="password"
              preserve={false}
              label={zh ? '登录密码（请自行保存）' : 'Password (save separately)'}
              rules={[{ required: true, min: 12, max: 72 }]}
            >
              <Input.Password autoComplete="new-password" />
            </Form.Item>
          ) : (
            <Form.Item
              name="ssh_key"
              preserve={false}
              label={zh ? 'SSH 公钥' : 'SSH public key'}
              rules={[{ required: true, pattern: /^ssh-(rsa|ed25519) [A-Za-z0-9+/=]+( [^\r\n]*)?$/ }]}
            >
              <Input.TextArea rows={2} placeholder="ssh-rsa …" />
            </Form.Item>
          )}
          <Form.Item
            name="publicIP"
            label={zh ? '新建标准公网 IPv4' : 'Create Standard public IPv4'}
            valuePropName="checked"
            extra={
              zh
                ? '默认仅有私网地址，需自行配置私网连接。标准公网 IPv4 可能单独计费。'
                : 'Private connectivity must be configured separately. Standard public IPv4 may cost extra.'
            }
          >
            <Switch />
          </Form.Item>
          {publicIP && (
            <Form.Item
              label={zh ? '允许 SSH 的来源 IPv4 / CIDR' : 'Allowed SSH source IPv4 / CIDR'}
              name="ssh_source"
              preserve={false}
              rules={[
                {
                  required: true,
                  pattern: /^([0-9]{1,3}\.){3}[0-9]{1,3}(\/([1-9]|[12][0-9]|3[0-2]))?$/,
                },
              ]}
            >
              <Input placeholder="203.0.113.9/32" />
            </Form.Item>
          )}
          <Collapse
            size="small"
            items={[
              {
                key: 'advanced',
                forceRender: true,
                label:
                  (zh ? '系统盘与高级选项' : 'Disk and advanced options') +
                  (p6 ? (zh ? ' · 高级 SSD P6 · 64 GiB' : ' · Premium SSD P6 · 64 GiB') : ''),
                children: (
                  <>
                    <Row gutter={16}>
                      <Col span={12}>
                        <Form.Item label={zh ? '系统盘' : 'OS disk'} name="disk" rules={required}>
                          <Select options={disks} />
                        </Form.Item>
                      </Col>
                      <Col span={12}>
                        <Form.Item label={zh ? '容量（GiB）' : 'Size (GiB)'} name="disk_gb">
                          <InputNumber
                            min={32}
                            max={4095}
                            precision={0}
                            style={{ width: '100%' }}
                            placeholder={zh ? '镜像默认' : 'Image default'}
                          />
                        </Form.Item>
                      </Col>
                    </Row>
                    <Form.Item label={zh ? '可用区' : 'Availability zone'} name="zone">
                      <Select
                        allowClear
                        disabled={!sku?.zones?.length}
                        placeholder={zh ? '自动' : 'Automatic'}
                        options={sku?.zones?.map((value) => ({ value, label: value }))}
                      />
                    </Form.Item>
                    <Form.Item
                      name="spot"
                      valuePropName="checked"
                      label="Azure Spot"
                      extra={
                        spot
                          ? zh
                            ? '可被抢占，回收时解除分配。'
                            : 'May be evicted and deallocated.'
                          : undefined
                      }
                    >
                      <Switch disabled={!sku?.spot} />
                    </Form.Item>
                    <Form.Item
                      name="init_script"
                      label={zh ? '初始化脚本（可选）' : 'Initialization script (optional)'}
                      extra={
                        zh
                          ? '使用 #! 或 #cloud-config 开头，请勿填写密钥。'
                          : 'Begin with #! or #cloud-config. Do not include secrets.'
                      }
                    >
                      <Input.TextArea rows={4} maxLength={65535} placeholder="#!/bin/bash" />
                    </Form.Item>
                  </>
                ),
              },
            ]}
          />
        </Form>
        {review && (
          <>
            <Descriptions
              column={1}
              bordered
              size="small"
              items={[
                {
                  label: zh ? '名称 / 资源组' : 'Name / Group',
                  children: review.name + ' / ' + review.group,
                },
                {
                  label: zh ? '区域 / 可用区' : 'Region / Zone',
                  children: review.region + ' / ' + (review.zone || 'Auto'),
                },
                { label: zh ? '规格' : 'Size', children: review.size + (review.spot ? ' · Spot' : '') },
                {
                  label: zh ? '初始化脚本' : 'Startup script',
                  children: review.init_script?.trim() ? (zh ? '已配置' : 'Configured') : '—',
                },
                {
                  label: zh ? '镜像' : 'Image',
                  children: imageLabels[review.image.replace('-arm', '')] + ' · ' + sku?.arch,
                },
                {
                  label: zh ? '登录' : 'Login',
                  children:
                    review.username + ' · ' + (review.ssh_key ? 'SSH' : zh ? '密码' : 'Password'),
                },
                {
                  label: zh ? '系统盘' : 'OS disk',
                  children:
                    disks.find((d) => d.value === review.disk)?.label +
                    (p6 ? ' P6' : '') +
                    (review.disk_gb ? ' · ' + review.disk_gb + ' GiB' : ''),
                },
                {
                  label: zh ? '网络' : 'Network',
                  children: review.ssh_source
                    ? 'IPv4 · SSH ← ' + review.ssh_source
                    : zh
                      ? '仅私网'
                      : 'Private only',
                },
              ]}
            />
            <Alert
              type="warning"
              showIcon
              message={
                zh ? '确认后将创建并启动虚拟机，可能产生费用。' : 'Creates and starts a billable VM.'
              }
              description={
                zh
                  ? '同时新建系统盘、虚拟网络、子网、安全组和网卡。部署失败时可能残留资源，请在 Azure 中核查。'
                  : 'Also creates an OS disk, VNet, subnet, security group and NIC. Check for remaining resources after a failed deployment.'
              }
            />
            {notice && <Alert type={matchesOffer ? 'info' : 'warning'} showIcon message={notice} />}
            <Typography.Text type="secondary">
              {hourly === undefined
                ? zh
                  ? '正在查询计算价格…'
                  : 'Loading price…'
                : hourly === null
                  ? zh
                    ? '暂无计算价格'
                    : 'Price unavailable'
                  : zh
                    ? '计算参考价 $' +
                      hourly +
                      ' / 小时，约 $' +
                      (hourly * 730).toFixed(2) +
                      ' / 730 小时，不含磁盘、公网 IP 和流量。'
                    : 'Compute only: $' +
                      hourly +
                      '/h ≈ $' +
                      (hourly * 730).toFixed(2) +
                      '/730 h, excluding disks, IP and traffic.'}
            </Typography.Text>
            <Typography.Link
              href="https://azure.microsoft.com/pricing/calculator/"
              target="_blank"
              rel="noopener noreferrer"
            >
              {zh ? '查看 Azure 价格计算器' : 'Azure pricing calculator'}
            </Typography.Link>
          </>
        )}
      </Space>
    </Drawer>
  );
}
