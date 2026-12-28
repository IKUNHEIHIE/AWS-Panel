import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Col,
  Collapse,
  Tag,
  Segmented,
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
  quotaCache,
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
import { LaunchFooter, sizes as panelWidths } from '../instances/InstanceUI';
import { ReloadOutlined } from '@ant-design/icons';
import QuotaInline from './QuotaInline';
import {
  newLaunchIdentity,
  resourceName,
  randomPassword,
  freeDisk,
  launchDefaults,
  preferredSize,
  supportsFreePreset,
} from './launchDefaults';

interface Props {
  zh: boolean;
  scope: Scope;
  context: string;
  defaultRegion: string;
  freeTierEnd?: string | null;
  jobKey: string;
  onClose: () => void;
  onCreated: (
    result: Progress & { name: string; group: string; withIp: boolean; passwordLogin: boolean },
    login?: { username: string; password: string }
  ) => void;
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
  const [identity] = useState(newLaunchIdentity);
  const [advanced, setAdvanced] = useState<string[]>([]);
  const [sort, setSort] = useState<'price' | 'family'>('price');
  const newGroup = Form.useWatch('create_group', form);
  const group = Form.useWatch('group', form);
  const name = Form.useWatch('name', form);
  const password = Form.useWatch('password', form);
  const image = Form.useWatch('image', form);
  const submitted = useRef(false);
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
          (sort === 'family' ? a.name.localeCompare(b.name, 'en', { numeric: true }) : 0) ||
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
  }, [sizes, prices.compute, spot, zh, freeActive, sort]);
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
    const sizeList = quotaCache.forScope(scope).sizes(region);
    sizeList
      .load()
      .then(() => {
        const result = sizeList.get();
        if (result.error) throw new Error(result.error);
        if (!result.data) throw new Error(zh ? '机型查询未完成' : 'Sizes unavailable');
        return result.data;
      })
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
  async function create(values: Fields) {
    if (!sku || loading || !catalog || submitted.current || (values.spot && !sku.spot)) return;
    setError('');
    const { auth, publicIP, public_ipv6, ssh_source, ssh_source_ipv6, ssh_key, password, ...data } =
      values;
    const request: Launch = {
      ...data,
      spot: !!values.spot,
      image: values.image + (arm ? '-arm' : ''),
      ...(auth === 'ssh' ? { ssh_key: ssh_key?.trim() } : { password }),
      ...launchNetwork({ publicIP, public_ipv6, ssh_source, ssh_source_ipv6 }),
    };
    submitted.current = true;
    setSaving(true);
    const login = request.password
      ? { username: request.username, password: request.password }
      : undefined;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('');
    const pending = {
      name: request.name,
      group: request.group,
      withIp: request.public_ipv6 || !!request.ssh_source,
      passwordLogin: !!login,
      deployment: 'awspanel-' + id,
      state: 'Unknown',
    };
    writeSession(jobKey, { job: pending });
    try {
      const p = await azure.create(scope, request, id);
      onCreated({ ...pending, ...p }, login);
    } catch (e: any) {
      if (!(e instanceof ApiError) || e.status >= 500 || e.status === 408) {
        onCreated(pending, login);
        return;
      }
      writeSession(jobKey, { job: null });
      submitted.current = false;
      setError(e.message);
      setSaving(false);
    }
  }
  return (
    <Drawer
      open
      title={
        <Space wrap>
          {zh ? '创建 Azure 实例' : 'Create Azure instance'}
          <Tag color="blue">{context}</Tag>
        </Space>
      }
      width={panelWidths.launch}
      onClose={onClose}
      maskClosable={false}
      closable={!saving}
      keyboard={!saving}
      footer={
        <LaunchFooter
          zh={zh}
          loading={saving}
          disabled={!sku || loading || !catalog || (spot && !sku.spot)}
          cancel={onClose}
          submit={() => form.submit()}
          price={
            sku && !loading
              ? (zh ? '预估月费 ' : 'Monthly estimate ') +
                (total === null ? (zh ? '报价不完整' : 'Incomplete') : money(total, zh))
              : zh
                ? '请选择实例机型'
                : 'Choose a size'
          }
          summary={[
            name,
            group,
            region,
            imageLabels[image],
            size,
            spot && 'Spot',
            capacity && capacity + ' GiB',
            publicIPv6 && 'IPv6',
            publicIP && 'IPv4',
          ]
            .filter(Boolean)
            .join(' · ')}
        />
      }
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        {error && !sizes.length && (
          <Alert
            showIcon
            type="error"
            message={error}
            action={
              !sizes.length ? (
                <Button
                  onClick={() => {
                    setError('');
                    if (region) void quotaCache.forScope(scope).sizes(region).refresh();
                    setReload((n) => n + 1);
                  }}
                >
                  {zh ? '重试' : 'Retry'}
                </Button>
              ) : undefined
            }
          />
        )}
        <Form
          layout="vertical"
          form={form}
          autoComplete="off"
          disabled={saving}
          onFinish={create}
          onFinishFailed={({ errorFields }) => {
            if (
              errorFields.some((f) =>
                [
                  'disk',
                  'disk_gb',
                  'ssh_source',
                  'ssh_source_ipv6',
                  'zone',
                  'init_script',
                ].includes(String(f.name[0]))
              )
            )
              setAdvanced(['advanced']);
            requestAnimationFrame(() =>
              form.scrollToField(errorFields[0]?.name, { block: 'center' })
            );
          }}
          initialValues={{
            region: defaultRegion,
            username: 'azureuser',
            ...identity,
            ...networkDefaults,
            ...launchDefaults(),
          }}
        >
          <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item
                label={zh ? '实例名称' : 'Instance name'}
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
                <Input
                  suffix={
                    <Button
                      type="text"
                      size="small"
                      aria-label={zh ? '重新生成实例名称' : 'Regenerate name'}
                      icon={<ReloadOutlined />}
                      onClick={() => form.setFieldValue('name', resourceName('vm'))}
                    />
                  }
                />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item
                label={
                  <Space>
                    {zh ? '资源组' : 'Resource group'}
                    <Form.Item name="create_group" noStyle>
                      <Radio.Group
                        size="small"
                        optionType="button"
                        buttonStyle="solid"
                        onChange={(e) =>
                          form.setFieldValue(
                            'group',
                            e.target.value ? resourceName('rg') : catalog?.groups[0]
                          )
                        }
                        options={[
                          { value: true, label: zh ? '新建' : 'New' },
                          {
                            value: false,
                            label: zh ? '已有' : 'Existing',
                            disabled: !catalog?.groups.length,
                          },
                        ]}
                      />
                    </Form.Item>
                  </Space>
                }
              >
                <Form.Item
                  name="group"
                  noStyle
                  rules={
                    newGroup
                      ? [
                          {
                            required: true,
                            pattern: /^[-\p{L}\p{N}_.()]{1,90}(?<!\.)$/u,
                            message: zh
                              ? '请填写有效的新资源组名称'
                              : 'Invalid resource group name',
                          },
                          {
                            validator: (_, v) =>
                              catalog?.groups.some((g) => g.toLowerCase() === v?.toLowerCase())
                                ? Promise.reject(
                                    new Error(
                                      zh
                                        ? '资源组已存在，请选择「已有」'
                                        : 'Group exists. Select Existing.'
                                    )
                                  )
                                : Promise.resolve(),
                          },
                        ]
                      : required
                  }
                >
                  {newGroup !== false ? (
                    <Input
                      suffix={
                        <Button
                          type="text"
                          size="small"
                          aria-label={zh ? '重新生成资源组' : 'Regenerate group'}
                          icon={<ReloadOutlined />}
                          onClick={() => form.setFieldValue('group', resourceName('rg'))}
                        />
                      }
                    />
                  ) : (
                    <Select
                      loading={!catalog}
                      showSearch
                      options={catalog?.groups.map((value) => ({ value }))}
                    />
                  )}
                </Form.Item>
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item label={zh ? '1. 区域' : '1. Region'} name="region" rules={required}>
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
              <Form.Item label={zh ? '2. 操作系统' : '2. OS image'} name="image" rules={required}>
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
            label={
              <Space wrap>
                {zh ? '3. 实例机型' : '3. Instance type'}
                <Tag>{spot ? 'Spot' : zh ? '按需' : 'On demand'}</Tag>
                <Segmented
                  size="small"
                  value={sort}
                  options={[
                    { value: 'family', label: zh ? '按系列' : 'By family' },
                    { value: 'price', label: zh ? '价格从低到高' : 'Price ↑' },
                  ]}
                  onChange={(v) => setSort(v as 'price' | 'family')}
                />
              </Space>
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
          {region && <div style={{ marginBottom: 16 }}>
            <QuotaInline scope={scope} region={region} sku={sku} spot={!!spot} zh={zh} />
          </div>}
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
              <Form.Item name="auth" label={zh ? '4. 登录方式' : '4. Authentication'}>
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
              label={
                <Space>
                  {zh ? '登录密码' : 'Login password'}
                  <Typography.Text copyable={{ text: password || '' }} />
                </Space>
              }
              extra={
                zh
                  ? '创建成功后，面板将自动加密保存用户名和密码。面板管理员可在「连接」中查看和复制。'
                  : 'After creation, the panel saves the login encrypted. Panel admins can view and copy it in Connect.'
              }
              rules={[
                { required: true, min: 12, max: 72 },
                {
                  validator: (_, v) =>
                    !v ||
                    [/[a-z]/, /[A-Z]/, /\d/, /[^\da-zA-Z]/].filter((re) => re.test(v)).length >= 3
                      ? Promise.resolve()
                      : Promise.reject(
                          new Error(
                            zh
                              ? '密码至少包含大写、小写、数字、符号中的三类'
                              : 'Use at least three character classes'
                          )
                        ),
                },
              ]}
            >
              <Input.Password
                autoComplete="new-password"
                addonAfter={
                  <Button
                    type="text"
                    size="small"
                    icon={<ReloadOutlined />}
                    aria-label={zh ? '重新生成密码' : 'Regenerate password'}
                    onClick={() => form.setFieldValue('password', randomPassword())}
                  />
                }
              />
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
          <Collapse
            activeKey={advanced}
            onChange={(keys) => setAdvanced(Array.isArray(keys) ? keys : [keys])}
            size="small"
            items={[
              {
                key: 'advanced',
                forceRender: true,
                label: (
                  <Space wrap>
                    {zh ? '高级选项' : 'Advanced options'}
                    <Tag>
                      {capacity || '—'} GiB · {diskMeter(disk, capacity)} · {diskCost(disk)}
                    </Tag>
                    {spot && <Tag color="purple">Spot</Tag>}
                    {publicIPv6 && <Tag color="cyan">IPv6</Tag>}
                    {publicIP && <Tag>IPv4</Tag>}
                  </Space>
                ),
                children: (
                  <>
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
                        (zh ? '新建标准公网 IPv6' : 'Create Standard public IPv6') +
                        ' · ' +
                        money(0, zh)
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
                      label={
                        (zh ? '新建标准公网 IPv4' : 'Create Standard public IPv4') +
                        ' · ' +
                        addressCost
                      }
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
                        label={
                          zh ? '允许 SSH 的来源 IPv4 / CIDR' : 'Allowed SSH source IPv4 / CIDR'
                        }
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
                          if (!checked && !sku)
                            form.setFieldValue('size', preferredSize(sizes)?.name);
                        }}
                      />
                    </Form.Item>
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
        <Typography.Text type="secondary">
          {zh
            ? '提交即创建并启动，可能产生费用。部署失败时请核对资源组及残留资源。'
            : 'Submitting creates and starts a billable instance. Check the resource group after any failure.'}
        </Typography.Text>
        {error && sizes.length > 0 && (
          <Alert
            type="error"
            showIcon
            message={error}
            action={
              <Button
                onClick={() => {
                  setError('');
                  setReload((n) => n + 1);
                }}
              >
                {zh ? '刷新资源组' : 'Refresh groups'}
              </Button>
            }
          />
        )}
      </Space>
    </Drawer>
  );
}
