import { useEffect, useMemo, useState } from 'react';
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
import {
  azure,
  type Scope,
  type Catalog,
  type Size,
  type Launch,
  type Progress,
} from '../../azure';
import { MonthlyEstimate, usePrices } from './Estimate';
import {
  diskMeter,
  diskPrice,
  estimate,
  hourlyPrice,
  ipPrice,
  money,
  monthly,
  publicIPv4,
} from './cost';
import { regionName, sizeName } from './regions';
import { launchNetwork, networkDefaults, validIPv6Source } from './network';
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
  const [reload, setReload] = useState(0);
  const region = Form.useWatch('region', form);
  const size = Form.useWatch('size', form);
  const auth = Form.useWatch('auth', form);
  const publicIP = Form.useWatch('publicIP', form);
  const publicIPv6 = Form.useWatch('public_ipv6', form);
  const spot = Form.useWatch('spot', form);
  const disk = Form.useWatch('disk', form);
  const capacity = Form.useWatch('disk_gb', form);
  const prices = usePrices(scope, catalog && region);
  const diskCost = (type: string) => money(diskPrice(prices.disk, type, capacity), zh);
  const addressCost = money(ipPrice(prices.ip, [publicIPv4]), zh);
  const sku = sizes.find((s) => s.name === size);
  const config = {
    size,
    os: 'Linux',
    spot: !!spot,
    os_disk_type: disk,
    os_disk_gb: capacity,
    ip_meters: [...(publicIP ? [publicIPv4] : []), ...(publicIPv6 ? ['IPv6'] : [])],
  };
  const total = estimate(prices, config).total;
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
  const options = useMemo(() => {
    const rate = (s: Size) => monthly(hourlyPrice(prices.compute, s.name, !!spot));
    const choices = sizes
      .filter((s) => !spot || s.spot)
      .sort(
        (a, b) =>
          (!spot ? Number(supportsFreePreset(b)) - Number(supportsFreePreset(a)) : 0) ||
          (rate(a) ?? Infinity) - (rate(b) ?? Infinity) ||
          Number(a.cpu) - Number(b.cpu) ||
          Number(a.memory) - Number(b.memory) ||
          a.name.localeCompare(b.name)
      );
    return choices.map((s) => ({
      value: s.name,
      label:
        sizeName(s.name, zh) +
        ' · ' +
        (s.cpu ?? '—') +
        'C' +
        (s.memory ?? '—') +
        'G · ' +
        money(rate(s), zh) +
        ' [' +
        s.arch +
        ']' +
        (freeActive && !spot && supportsFreePreset(s)
          ? zh
            ? ' · 免费服务候选'
            : ' · Free tier candidate'
          : ''),
    }));
  }, [sizes, prices.compute, spot, zh, freeActive]);
  const diskOptions = [
    { value: 'StandardSSD_LRS', label: zh ? '标准 SSD' : 'Standard SSD' },
    { value: 'Standard_LRS', label: zh ? '标准 HDD' : 'Standard HDD' },
    { value: 'Premium_LRS', label: zh ? '高级 SSD' : 'Premium SSD', disabled: !sku?.premium },
  ];
  const disks = diskOptions.map((d) => ({ ...d, label: d.label + ' · ' + diskCost(d.value) }));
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
        setSizes(data);
        if (!data.length)
          setError(zh ? '当前区域没有可用规格' : 'No sizes available in this region');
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
    if (!sku || loading || (values.spot && !sku.spot)) return;
    setError('');
    const { auth, publicIP, public_ipv6, ssh_source, ssh_source_ipv6, ssh_key, password, ...data } =
      values;
    setReview({
      ...data,
      spot: !!values.spot,
      image: values.image + (arm ? '-arm' : ''),
      ...(auth === 'ssh' ? { ssh_key: ssh_key?.trim() } : { password }),
      ...launchNetwork({ publicIP, public_ipv6, ssh_source, ssh_source_ipv6 }),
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
      withIp: review.public_ipv6 || !!review.ssh_source,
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
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <Typography.Text strong aria-live="polite">
            {sku && !loading && (zh ? '预估月费 ' : 'Monthly estimate ')}
            {sku &&
              !loading &&
              (total === null ? (zh ? '报价不完整' : 'Incomplete') : money(total, zh))}
          </Typography.Text>
          <Space wrap>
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
        </div>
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
            ...networkDefaults,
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
                  options={catalog?.regions.map((r) => ({
                    ...r,
                    label: regionName(r.value, zh, r.label),
                  }))}
                  onChange={() => form.setFieldsValue({ size: undefined, ...launchDefaults() })}
                />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item label={zh ? '系统镜像' : 'Image'} name="image" rules={required}>
                <Select
                  options={Object.entries(imageLabels)
                    .filter(([k]) => !arm || k !== 'debian12')
                    .map(([value, label]) => ({
                      value,
                      label: label + (arm ? ' · Arm64' : ' · x64'),
                    }))}
                />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item
            name="spot"
            label="Azure Spot"
            valuePropName="checked"
            style={{ marginBottom: 12 }}
            extra={
              spot
                ? zh
                  ? '仅列出可抢占机型，回收时解除分配。'
                  : 'Showing eligible Spot sizes only. Evicted VMs are deallocated.'
                : undefined
            }
          >
            <Switch
              disabled={loading || !sizes.some((s) => s.spot)}
              onChange={(checked) => {
                if (checked && !sku?.spot) form.setFieldValue('size', undefined);
                if (!checked && !sku) form.setFieldValue('size', preferredSize(sizes)?.name);
              }}
            />
          </Form.Item>
          <Form.Item
            label={
              zh
                ? spot
                  ? '实例规格 · Spot 月价'
                  : '实例规格 · 按需月价'
                : spot
                  ? 'VM size · Spot'
                  : 'VM size · On-demand'
            }
            name="size"
            rules={required}
            extra={
              spot && !sku
                ? zh
                  ? '请选择支持 Spot 的机型。'
                  : 'Select a Spot-eligible size.'
                : notice
            }
          >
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
              onChange={(name) => {
                const chosen = sizes.find((s) => s.name === name);
                const defaults = launchDefaults(chosen);
                const previous = launchDefaults(sku);
                const customDisk = disk !== previous.disk || capacity !== previous.disk_gb;
                form.setFieldsValue({
                  ...defaults,
                  ...(customDisk && (disk !== 'Premium_LRS' || chosen?.premium)
                    ? { disk, disk_gb: capacity }
                    : {}),
                  spot: !!spot && !!chosen?.spot,
                });
              }}
              options={options}
            />
          </Form.Item>
          {!loading && !spot && sizes.length > 0 && !sku && (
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
              rules={[
                { required: true, pattern: /^ssh-(rsa|ed25519) [A-Za-z0-9+/=]+( [^\r\n]*)?$/ },
              ]}
            >
              <Input.TextArea rows={2} placeholder="ssh-rsa …" />
            </Form.Item>
          )}
          <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item label={zh ? '系统盘' : 'OS disk'} name="disk" rules={required}>
                <Select options={disks} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item
                label={zh ? '容量（GiB）' : 'Size (GiB)'}
                name="disk_gb"
                extra={diskMeter(disk, capacity)}
              >
                <InputNumber
                  addonAfter={diskCost(disk)}
                  min={32}
                  max={4095}
                  precision={0}
                  style={{ width: '100%' }}
                  placeholder={zh ? '镜像默认' : 'Image default'}
                />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item
            name="public_ipv6"
            label={
              (zh ? '新建标准公网 IPv6' : 'Create Standard public IPv6') + ' · ' + money(0, zh)
            }
            valuePropName="checked"
            extra={
              zh
                ? '地址免费，流量可能计费。使用 IPv6 连接需要本地网络支持 IPv6。'
                : 'No address fee. Traffic may cost extra. Your network must support IPv6 to connect.'
            }
          >
            <Switch />
          </Form.Item>
          {publicIPv6 && (
            <Form.Item
              label={
                zh
                  ? '允许 SSH 的来源 IPv6 / CIDR（可选）'
                  : 'Allowed SSH source IPv6 / CIDR (optional)'
              }
              name="ssh_source_ipv6"
              preserve={false}
              extra={
                zh
                  ? '留空不开放 IPv6 公网 SSH，之后可在防火墙中设置。'
                  : 'Leave blank to keep SSH closed over public IPv6. You can allow it later in Firewall.'
              }
              rules={[
                {
                  validator: (_, value) =>
                    validIPv6Source(value)
                      ? Promise.resolve()
                      : Promise.reject(
                          new Error(
                            zh
                              ? '请输入有效的 IPv6 或 CIDR，不允许 ::/0'
                              : 'Enter an IPv6 address or CIDR. ::/0 is not allowed.'
                          )
                        ),
                },
              ]}
            >
              <Input placeholder="2001:db8::1/128" />
            </Form.Item>
          )}
          <Form.Item
            name="publicIP"
            label={(zh ? '新建标准公网 IPv4' : 'Create Standard public IPv4') + ' · ' + addressCost}
            valuePropName="checked"
            extra={
              zh
                ? '标准公网 IPv4 可能单独计费。关闭两种公网地址后仅可通过私网连接。'
                : 'Standard public IPv4 may cost extra. Disable both public addresses for private access only.'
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
                label: zh ? '高级选项' : 'Advanced options',
                children: (
                  <>
                    <Form.Item label={zh ? '可用区' : 'Availability zone'} name="zone">
                      <Select
                        allowClear
                        disabled={!sku?.zones?.length}
                        placeholder={zh ? '自动' : 'Automatic'}
                        options={sku?.zones?.map((value) => ({ value, label: value }))}
                      />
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
        {region && sku && !loading && <MonthlyEstimate zh={zh} prices={prices} config={config} />}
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
                  children:
                    regionName(review.region, zh) + ' / ' + (review.zone || (zh ? '自动' : 'Auto')),
                },
                {
                  label: zh ? '规格' : 'Size',
                  children: sizeName(review.size, zh) + (review.spot ? ' · Spot' : ''),
                },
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
                    diskOptions.find((d) => d.value === review.disk)?.label +
                    (p6 ? ' P6' : '') +
                    (review.disk_gb ? ' · ' + review.disk_gb + ' GiB' : ''),
                },
                {
                  label: zh ? '网络' : 'Network',
                  children: (
                    <>
                      {review.public_ipv6 && (
                        <div>
                          {zh ? '公网 IPv6 · ' : 'Public IPv6 · '}
                          {review.ssh_source_ipv6
                            ? 'SSH ← ' + review.ssh_source_ipv6
                            : zh
                              ? '未开放公网 SSH'
                              : 'Public SSH closed'}
                        </div>
                      )}
                      {review.ssh_source && (
                        <div>
                          {zh ? '公网 IPv4 · SSH ← ' : 'Public IPv4 · SSH ← '}
                          {review.ssh_source}
                        </div>
                      )}
                      {!review.public_ipv6 &&
                        !review.ssh_source &&
                        (zh ? '仅私网' : 'Private only')}
                    </>
                  ),
                },
              ]}
            />
            <Alert
              type="warning"
              showIcon
              message={
                zh
                  ? '确认后将创建并启动虚拟机，可能产生费用。'
                  : 'Creates and starts a billable VM.'
              }
              description={
                zh
                  ? '同时新建系统盘、虚拟网络、子网、安全组和网卡。部署失败时可能残留资源，请在 Azure 中核查。'
                  : 'Also creates an OS disk, VNet, subnet, security group and NIC. Check for remaining resources after a failed deployment.'
              }
            />
            {notice && <Alert type={matchesOffer ? 'info' : 'warning'} showIcon message={notice} />}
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
