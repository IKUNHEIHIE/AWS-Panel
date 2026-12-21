import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiOutlined,
  CloudDownloadOutlined,
  CloudUploadOutlined,
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DownOutlined,
  DownloadOutlined,
  EditOutlined,
  ExportOutlined,
  EyeOutlined,
  FolderOpenOutlined,
  GlobalOutlined,
  KeyOutlined,
  LockOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  PoweroffOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  RocketOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  SearchOutlined,
  SettingOutlined,
  StarFilled,
  StarOutlined,
  SwapOutlined,
  SyncOutlined,
  ThunderboltOutlined,
  UserOutlined,
  WarningOutlined,
  WindowsOutlined,
} from '@ant-design/icons';
import {
  CheckCard,
  DrawerForm,
  ModalForm,
  ProCard,
  ProDescriptions,
  ProForm,
  ProFormDigit,
  ProFormRadio,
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
  Badge,
  Button,
  Checkbox,
  Col,
  Collapse,
  Drawer,
  Dropdown,
  Grid,
  Input,
  Modal,
  Popconfirm,
  Row,
  Segmented,
  Select,
  Space,
  Steps,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { MenuProps } from 'antd';
import { AccountSelect } from '../AccountSelect';
import { api, formatBytes, formatDuration } from '../api';
import { ElasticIpPanel } from '../ElasticIpPanel';
import {
  useGroupedFavoriteSelectProps,
  useRegionFavorites,
  useRegionSelectProps,
} from '../regionFavorites';
import { readSession, writeSession } from '../storage';
import type {
  AccountSummary,
  BindableEc2Instance,
  Ec2Instance,
  ElasticIpItem,
  InstanceTypeInfo,
  LaunchTemplate,
  ManagedKeyPairSummary,
  OrphanedEipItem,
  OsInfo,
  ProbeResult,
  QuotaItem,
  RegionInfo,
  RegionStatusItem,
  RegionStatusesResponse,
  ScannedInstanceItem,
} from '../types';

interface Props {
  lang: 'zh' | 'en';
  accountKey: string;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  onSelectAccount: (id: string) => AccountSummary | null;
  onManageAccounts: () => void;
  regions: RegionInfo[];
  osList: OsInfo[];
  defaultInstanceTypes: InstanceTypeInfo[];
  defaultRegion: string;
}

interface Ec2SessionCache {
  activeTab: 'instances' | 'eips' | 'quota' | 'scan';
  quotaRegion: string;
  quotas: QuotaItem[];
  regionStatuses?: RegionStatusesResponse | null;
  launchMode: 'general' | 'http' | 'socks5';
  authType: 'password' | 'key_pair';
  launchRegion: string;
  listRegion: string;
  includeTraffic: boolean;
  instances: Ec2Instance[];
  eips?: ElasticIpItem[];
  formDraft?: Record<string, any>;
}

function generatePassword(len = 16): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const arr = new Uint32Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (x) => chars[x % chars.length]).join('');
}

/** Rough On-Demand monthly USD numeric estimate (ap-southeast-1 ballpark) */
function estimateOnDemandMonthlyNum(it: InstanceTypeInfo): number {
  const t = it.instance_type;
  const known: Record<string, number> = {
    't2.nano': 5,
    't2.micro': 10,
    't2.small': 20,
    't2.medium': 40,
    't3.nano': 4,
    't3.micro': 8,
    't3.small': 17,
    't3.medium': 34,
    't3.large': 68,
    't3a.micro': 7,
    't3a.small': 15,
    't3a.medium': 30,
    't4g.nano': 3,
    't4g.micro': 7,
    't4g.small': 14,
    't4g.medium': 27,
    't4g.large': 55,
    't8i.micro': 8,
    't8i.small': 16,
    't9g.micro': 7,
    't9g.small': 14,
    'c5.large': 71,
    'c6i.large': 71,
    'c7i-flex.large': 62,
    'c7i.large': 74,
    'c7g.medium': 29,
    'c7g.large': 58,
    'm5.large': 87,
    'm6i.large': 87,
    'm7i-flex.large': 74,
    'm7i.large': 92,
    'm7g.medium': 36,
    'm7g.large': 72,
    'r5.large': 110,
    'r6i.large': 110,
    'g4dn.xlarge': 430,
    'g5.xlarge': 850,
  };
  if (known[t]) return known[t];
  return Math.max(3, Math.round(it.vcpu * 20 + it.memory_gib * 3));
}

interface SpotPriceEntry {
  min_hourly: number;
  max_hourly: number;
  min_monthly: number;
  max_monthly: number;
  cheapest_az: string;
  az_hourly?: Record<string, number>;
}

function formatUsdMonthly(val: number): string {
  if (val < 10) return `$${val.toFixed(2)}/mo`;
  if (val < 100) return `$${val.toFixed(1)}/mo`;
  return `$${Math.round(val)}/mo`;
}

function effectiveMonthlyUsdNum(
  it: InstanceTypeInfo,
  isSpot = false,
  spotEntry?: SpotPriceEntry
): number {
  if (isSpot) {
    if (spotEntry && spotEntry.min_monthly > 0) {
      return spotEntry.min_monthly;
    }
    return Math.max(1, estimateOnDemandMonthlyNum(it) * 0.35);
  }
  return estimateOnDemandMonthlyNum(it);
}

function estimateMonthlyUsd(
  it: InstanceTypeInfo,
  isSpot = false,
  spotEntry?: SpotPriceEntry
): string {
  if (isSpot) {
    if (spotEntry && spotEntry.min_monthly > 0) {
      return `Spot ${formatUsdMonthly(spotEntry.min_monthly)}`;
    }
    const fallbackSpot = Math.max(1, estimateOnDemandMonthlyNum(it) * 0.35);
    return `Spot ~${formatUsdMonthly(fallbackSpot)}`;
  }
  return `~$${estimateOnDemandMonthlyNum(it)}/mo`;
}

function groupCategory(instanceType: string, lang: 'zh' | 'en'): string {
  const fam = instanceType.split('.')[0] || '';
  if (fam.startsWith('t')) return lang === 'zh' ? '入门突发 (T 系列 · 性价比高)' : 'Burstable (T Family)';
  if (fam.startsWith('m')) return lang === 'zh' ? '通用均衡 (M 系列)' : 'General Purpose (M Family)';
  if (fam.startsWith('c')) return lang === 'zh' ? '计算优化 (C 系列)' : 'Compute Optimized (C Family)';
  if (fam.startsWith('r') || fam.startsWith('x')) return lang === 'zh' ? '内存优化 (R/X 系列)' : 'Memory Optimized (R/X)';
  if (fam.startsWith('g') || fam.startsWith('p')) return lang === 'zh' ? 'GPU 加速 (G/P 系列)' : 'GPU Accelerated (G/P)';
  return lang === 'zh' ? '其他机型' : 'Other';
}

export const Ec2Page: React.FC<Props> = ({
  lang,
  accountKey,
  accounts,
  activeAccount,
  onSelectAccount,
  onManageAccounts,
  regions,
  osList,
  defaultInstanceTypes,
  defaultRegion,
}) => {
  const { message, modal } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const initRegion = defaultRegion || 'ap-southeast-1';
  const cacheKey = `awspanel_ec2_${accountKey}`;
  const defaultCache: Ec2SessionCache = {
    activeTab: 'instances',
    quotaRegion: initRegion,
    quotas: [],
    launchMode: 'general',
    authType: 'password',
    launchRegion: initRegion,
    listRegion: initRegion,
    includeTraffic: true,
    instances: [],
  };
  const cached = readSession<Ec2SessionCache>(cacheKey, defaultCache);

  // Page Tab state
  const [activeTab, setActiveTabState] = useState<'instances' | 'eips' | 'quota' | 'scan'>(
    cached.activeTab || 'instances'
  );
  const setActiveTab = (t: 'instances' | 'eips' | 'quota' | 'scan') => {
    setActiveTabState(t);
    writeSession<Ec2SessionCache>(cacheKey, { activeTab: t });
  };

  // Quota state
  const [quotaRegion, setQuotaRegionState] = useState(cached.quotaRegion);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [quotas, setQuotas] = useState<QuotaItem[]>(cached.quotas);

  // Launch Drawer & Form state
  const [launchDrawerOpen, setLaunchDrawerOpen] = useState(false);
  const [launchForm] = ProForm.useForm();
  const [selectedPreset, setSelectedPreset] = useState<string | undefined>('lite');
  const [launchMode, setLaunchModeState] = useState<'general' | 'http' | 'socks5'>(cached.launchMode);
  const [authType, setAuthTypeState] = useState<'password' | 'key_pair'>(cached.authType);
  const [launchRegion, setLaunchRegionState] = useState(cached.launchRegion);
  const [selectedInstanceType, setSelectedInstanceType] = useState<string>(
    cached.formDraft?.instance_type || 't3.micro'
  );
  const [selectedOsId, setSelectedOsId] = useState<string>(
    cached.formDraft?.os_id || 'ubuntu-24.04'
  );
  const [spotPricesMap, setSpotPricesMap] = useState<Record<string, SpotPriceEntry>>({});
  const [spotPricesKey, setSpotPricesKey] = useState<string>('');
  const [spotPricesLoading, setSpotPricesLoading] = useState(false);
  const [instanceTypeSort, setInstanceTypeSortState] = useState<'family' | 'price_asc'>(() => {
    try {
      return localStorage.getItem('awspanel_ec2_type_sort') === 'price_asc' ? 'price_asc' : 'family';
    } catch {
      return 'family';
    }
  });
  const setInstanceTypeSort = (mode: 'family' | 'price_asc') => {
    setInstanceTypeSortState(mode);
    try {
      localStorage.setItem('awspanel_ec2_type_sort', mode);
    } catch {
      // ignore storage error
    }
  };
  const [advSummary, setAdvSummary] = useState<{
    disk_gb: number;
    count: number;
    spot: boolean;
    ipv6: boolean;
    wavelength: boolean;
    has_userdata: boolean;
    instance_name: string;
    data_disk_type: string;
    data_disk_gb: number;
  }>({
    disk_gb: Number(cached.formDraft?.disk_gb || 8),
    count: Number(cached.formDraft?.count || 1),
    spot: Boolean(cached.formDraft?.spot),
    ipv6: Boolean(cached.formDraft?.ipv6),
    wavelength: Boolean(cached.formDraft?.wavelength),
    has_userdata: Boolean(cached.formDraft?.userdata),
    instance_name: cached.formDraft?.instance_name || '',
    data_disk_type: cached.formDraft?.data_disk_type || '',
    data_disk_gb: Number(cached.formDraft?.data_disk_gb || 125),
  });
  const [instanceTypes, setInstanceTypes] = useState<InstanceTypeInfo[]>(defaultInstanceTypes);
  const [syncingTypes, setSyncingTypes] = useState(false);
  const [keyPairs, setKeyPairs] = useState<Array<{ key_name: string }>>([]);
  const [loadingKeys, setLoadingKeys] = useState(false);
  const [launching, setLaunching] = useState(false);

  // Templates state
  const [templates, setTemplates] = useState<LaunchTemplate[]>([]);
  const [loadTplOpen, setLoadTplOpen] = useState(false);
  const [selectedTplId, setSelectedTplId] = useState<string | undefined>();

  // Check Instances & Elastic IPs state
  const [listRegion, setListRegionState] = useState(cached.listRegion);
  const [includeTraffic, setIncludeTrafficState] = useState(cached.includeTraffic);
  const [hideTerminated, setHideTerminated] = useState(true);
  const [listLoading, setListLoading] = useState(false);
  const [instances, setInstances] = useState<Ec2Instance[]>(cached.instances);
  const [eips, setEips] = useState<ElasticIpItem[]>(cached.eips || []);
  const [eipLoading, setEipLoading] = useState(false);
  const [eipBindableInstances, setEipBindableInstances] = useState<BindableEc2Instance[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);

  const setQuotaRegion = (r: string) => {
    setQuotaRegionState(r);
    writeSession<Ec2SessionCache>(cacheKey, { quotaRegion: r });
  };
  const setLaunchMode = (m: 'general' | 'http' | 'socks5') => {
    setLaunchModeState(m);
    writeSession<Ec2SessionCache>(cacheKey, { launchMode: m });
  };
  const setAuthType = (a: 'password' | 'key_pair') => {
    setAuthTypeState(a);
    writeSession<Ec2SessionCache>(cacheKey, { authType: a });
  };
  const setLaunchRegion = (r: string) => {
    setLaunchRegionState(r);
    writeSession<Ec2SessionCache>(cacheKey, { launchRegion: r });
  };
  const setListRegion = (r: string) => {
    setListRegionState(r);
    writeSession<Ec2SessionCache>(cacheKey, { listRegion: r });
  };
  const setIncludeTraffic = (v: boolean) => {
    setIncludeTrafficState(v);
    writeSession<Ec2SessionCache>(cacheKey, { includeTraffic: v });
  };

  useEffect(() => {
    const next = readSession<Ec2SessionCache>(cacheKey, defaultCache);
    setActiveTabState(next.activeTab || 'instances');
    setQuotaRegionState(next.quotaRegion);
    setQuotas(next.quotas);
    setRegionStatuses(next.regionStatuses ?? null);
    setLaunchModeState(next.launchMode);
    setAuthTypeState(next.authType);
    setLaunchRegionState(next.launchRegion);
    setListRegionState(next.listRegion);
    setIncludeTrafficState(next.includeTraffic);
    setInstances(next.instances);
    setEips(next.eips || []);
    setEipBindableInstances([]);
    setSelectedKeys([]);
    setScanData(null);
    setKeyPairs([]);
    if (next.formDraft) {
      launchForm.setFieldsValue({
        ...next.formDraft,
        key_name: next.formDraft.key_name ?? undefined,
      });
      if (next.formDraft.instance_type) setSelectedInstanceType(next.formDraft.instance_type);
      if (next.formDraft.os_id) setSelectedOsId(next.formDraft.os_id);
      setAdvSummary({
        disk_gb: Number(next.formDraft.disk_gb || 8),
        count: Number(next.formDraft.count || 1),
        spot: Boolean(next.formDraft.spot),
        ipv6: Boolean(next.formDraft.ipv6),
        wavelength: Boolean(next.formDraft.wavelength),
        has_userdata: Boolean(next.formDraft.userdata),
        instance_name: next.formDraft.instance_name || '',
        data_disk_type: next.formDraft.data_disk_type || '',
        data_disk_gb: Number(next.formDraft.data_disk_gb || 125),
      });
    } else {
      launchForm.setFieldsValue({
        region: next.launchRegion,
        key_name: undefined,
      });
    }
  }, [cacheKey]);

  const [actionBusy, setActionBusy] = useState(false);
  const [detailInstance, setDetailInstance] = useState<Ec2Instance | null>(null);
  const [connectInstance, setConnectInstance] = useState<Ec2Instance | null>(null);
  const [connectCredLoading, setConnectCredLoading] = useState(false);
  const [connectCred, setConnectCred] = useState<{
    saved_password?: string | null;
    saved_username?: string | null;
    saved_password_at?: string | null;
    managed_key?: ManagedKeyPairSummary | null;
  } | null>(null);
  const [resetPwdTarget, setResetPwdTarget] = useState<Ec2Instance | null>(null);
  const [resetPwdBusy, setResetPwdBusy] = useState(false);
  const [resetPwdForm] = ProForm.useForm();

  const openConnectModal = async (inst: Ec2Instance) => {
    setConnectInstance(inst);
    setConnectCred(null);
    setConnectCredLoading(true);
    try {
      const res = await api.getEc2Credential(listRegion, inst.instance_id, inst.key_name || undefined);
      setConnectCred(res);
    } catch {
      setConnectCred(null);
    } finally {
      setConnectCredLoading(false);
    }
  };

  const openResetPasswordModal = (inst: Ec2Instance) => {
    setResetPwdTarget(inst);
    resetPwdForm.setFieldsValue({ new_password: generatePassword(16) });
  };

  // Action Modals state
  const [exportOpen, setExportOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [winPwdOpen, setWinPwdOpen] = useState(false);
  const [winPwdResult, setWinPwdResult] = useState<string | null>(null);
  const [managedKeys, setManagedKeys] = useState<ManagedKeyPairSummary[]>([]);
  const [reinstallOpen, setReinstallOpen] = useState(false);
  const [userDataOpen, setUserDataOpen] = useState(false);
  const [userDataInitial, setUserDataInitial] = useState('');
  const [manageIpsOpen, setManageIpsOpen] = useState(false);
  const [manageIpsLoading, setManageIpsLoading] = useState(false);
  const [eniInterfaces, setEniInterfaces] = useState<any[]>([]);
  const [agaOpen, setAgaOpen] = useState(false);
  const [agaResult, setAgaResult] = useState<any>(null);

  // Termination Protection modal state
  const [protectOpen, setProtectOpen] = useState(false);
  const [protectLoading, setProtectLoading] = useState(false);
  const [protectEnabled, setProtectEnabled] = useState(false);

  // Firewall / Security Group modal state
  const [fwOpen, setFwOpen] = useState(false);
  const [fwLoading, setFwLoading] = useState(false);
  const [fwGroups, setFwGroups] = useState<any[]>([]);
  const [fwSelectedSg, setFwSelectedSg] = useState<string | undefined>();
  const [fwForm] = ProForm.useForm();

  // Launch Progress & Connect Info Modal state
  const [launchTracker, setLaunchTracker] = useState<{
    open: boolean;
    region: string;
    instanceIds: string[];
    amiId: string;
    amiName: string;
    mode: 'general' | 'http' | 'socks5';
    authType: 'password' | 'key_pair';
    defaultUser: string;
    osFamily: string;
    password: string;
    keyName?: string | null;
    proxyUser: string;
    proxyPort: number;
    ipv6: boolean;
    wavelengthNote?: string;
    polling: boolean;
    trackedInstances: Ec2Instance[];
    probeResults: Record<string, ProbeResult>;
    probingId?: string | null;
  } | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  // Multi-Region Scan state
  const [scanLoading, setScanLoading] = useState(false);
  const [scanData, setScanData] = useState<{
    scanned_regions: string[];
    instances: ScannedInstanceItem[];
    orphaned_eips: OrphanedEipItem[];
  } | null>(null);

  // AWS Region Opt-In Management state (in Quota & Regions tab)
  const [regionStatuses, setRegionStatuses] = useState<RegionStatusesResponse | null>(
    cached.regionStatuses ?? null
  );
  const [regionStatusLoading, setRegionStatusLoading] = useState(false);
  const [regionStatusFilter, setRegionStatusFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [regionStatusSearch, setRegionStatusSearch] = useState('');
  const [regionActionBusy, setRegionActionBusy] = useState<string | null>(null);
  const quotaCardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setInstanceTypes(defaultInstanceTypes);
  }, [defaultInstanceTypes]);

  useEffect(() => {
    api.listTemplates().then(setTemplates).catch(() => {});
  }, []);

  const { favorites, isFavorite, toggleFavorite } = useRegionFavorites();

  // Account capability restrictions (AWS Free Plan / SCP-restricted accounts)
  const accountProfile = activeAccount?.profile || null;
  const allowedEc2RegionCodes = accountProfile?.allowed_ec2_regions || [];
  const isFreeTierRestricted = Boolean(
    accountProfile?.restricted_to_free_tier &&
      (accountProfile?.allowed_ec2_instance_types?.length || 0) > 0
  );
  const spotAllowed = accountProfile?.spot_allowed !== false;

  const effectiveRegions = useMemo(() => {
    if (allowedEc2RegionCodes.length === 0) return regions;
    const set = new Set(allowedEc2RegionCodes);
    const filtered = regions.filter((r) => set.has(r.code));
    return filtered.length > 0 ? filtered : regions;
  }, [regions, allowedEc2RegionCodes]);

  const effectiveInstanceTypes = useMemo(() => {
    if (isFreeTierRestricted && accountProfile?.allowed_ec2_instance_types?.length) {
      return accountProfile.allowed_ec2_instance_types;
    }
    return instanceTypes;
  }, [isFreeTierRestricted, accountProfile, instanceTypes]);

  useEffect(() => {
    if (allowedEc2RegionCodes.length === 0) return;
    const fallback = allowedEc2RegionCodes[0];
    if (!allowedEc2RegionCodes.includes(listRegion)) {
      setListRegion(fallback);
    }
    if (!allowedEc2RegionCodes.includes(launchRegion)) {
      setLaunchRegion(fallback);
      launchForm.setFieldValue('region', fallback);
    }
    if (!allowedEc2RegionCodes.includes(quotaRegion)) {
      setQuotaRegion(fallback);
    }
  }, [allowedEc2RegionCodes, listRegion, launchRegion, quotaRegion]);

  useEffect(() => {
    if (!spotAllowed && advSummary.spot) {
      launchForm.setFieldValue('spot', false);
      setAdvSummary((p) => ({ ...p, spot: false }));
    }
  }, [spotAllowed, advSummary.spot]);

  useEffect(() => {
    if (!isFreeTierRestricted || effectiveInstanceTypes.length === 0) return;
    if (!effectiveInstanceTypes.some((t) => t.instance_type === selectedInstanceType)) {
      const preferred =
        effectiveInstanceTypes.find((t) => t.instance_type === 't3.micro')?.instance_type ||
        effectiveInstanceTypes[0].instance_type;
      setSelectedInstanceType(preferred);
      launchForm.setFieldValue('instance_type', preferred);
    }
  }, [isFreeTierRestricted, effectiveInstanceTypes, selectedInstanceType]);

  const regionSelectProps = useRegionSelectProps(effectiveRegions, lang);

  const enabledQuotaRegions = useMemo<RegionInfo[]>(() => {
    const allowedSet =
      allowedEc2RegionCodes.length > 0 ? new Set(allowedEc2RegionCodes) : null;
    if (regionStatuses) {
      const catalogMap = new Map(regions.map((r) => [r.code, r]));
      return regionStatuses.regions
        .filter((r) => r.enabled && (!allowedSet || allowedSet.has(r.code)))
        .map(
          (r) =>
            catalogMap.get(r.code) ?? {
              code: r.code,
              flag: r.flag,
              name_zh: r.name_zh,
              name_en: r.name_en,
              popular: false,
              lightsail: false,
            }
        );
    }
    if (allowedSet) {
      return effectiveRegions;
    }
    const current = regions.find((r) => r.code === quotaRegion);
    return current ? [current] : [];
  }, [regionStatuses, regions, quotaRegion, allowedEc2RegionCodes, effectiveRegions]);

  const quotaRegionSelectProps = useRegionSelectProps(enabledQuotaRegions, lang);

  useEffect(() => {
    if (!regionStatuses || enabledQuotaRegions.length === 0) return;
    if (!enabledQuotaRegions.some((r) => r.code === quotaRegion)) {
      const fallback =
        enabledQuotaRegions.find((r) => r.code === defaultRegion)?.code ||
        enabledQuotaRegions[0].code;
      setQuotaRegion(fallback);
    }
  }, [regionStatuses, enabledQuotaRegions, quotaRegion, defaultRegion]);

  const handleLoadRegionStatuses = async (silent = false) => {
    setRegionStatusLoading(true);
    try {
      const res = await api.listRegionStatuses();
      setRegionStatuses(res);
      writeSession<Ec2SessionCache>(cacheKey, { regionStatuses: res });
      if (!silent) {
        message.success(
          lang === 'zh'
            ? `已刷新 ${res.summary.total} 个地区状态（已开启 ${res.summary.enabled} / 未开启 ${res.summary.disabled}）`
            : `Loaded ${res.summary.total} regions (${res.summary.enabled} enabled, ${res.summary.disabled} disabled)`
        );
      }
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setRegionStatusLoading(false);
    }
  };

  useEffect(() => {
    const cachedForAcc = readSession<Ec2SessionCache>(cacheKey, defaultCache).regionStatuses ?? null;
    if (activeTab === 'quota' && !cachedForAcc && !regionStatusLoading) {
      handleLoadRegionStatuses(true);
    }
  }, [activeTab, accountKey]);

  const handleToggleRegionOptIn = async (code: string, action: 'enable' | 'disable') => {
    setRegionActionBusy(code);
    try {
      if (action === 'enable') {
        await api.enableRegion(code);
        message.success(
          lang === 'zh'
            ? `已提交开启 ${code} 请求，AWS 后台处理通常需要 2–10 分钟`
            : `Enable request submitted for ${code} (takes ~2–10 mins)`
        );
      } else {
        await api.disableRegion(code);
        message.success(
          lang === 'zh'
            ? `已提交关闭 ${code} 请求，AWS 后台处理通常需要数分钟`
            : `Disable request submitted for ${code}`
        );
      }
      await handleLoadRegionStatuses(true);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setRegionActionBusy(null);
    }
  };

  const filteredRegionStatuses = useMemo(() => {
    const list = regionStatuses?.regions || [];
    const q = regionStatusSearch.trim().toLowerCase();
    const favOrder = new Map(favorites.map((c, idx) => [c, idx]));

    return list
      .filter((r) => {
        if (regionStatusFilter === 'enabled' && !r.enabled) return false;
        if (
          regionStatusFilter === 'disabled' &&
          r.opt_status !== 'DISABLED' &&
          r.opt_status !== 'ENABLING' &&
          r.opt_status !== 'DISABLING'
        ) {
          return false;
        }
        if (q) {
          return (
            r.code.toLowerCase().includes(q) ||
            r.name_zh.toLowerCase().includes(q) ||
            r.name_en.toLowerCase().includes(q)
          );
        }
        return true;
      })
      .sort((a, b) => {
        const fa = favOrder.has(a.code) ? favOrder.get(a.code)! : Number.MAX_SAFE_INTEGER;
        const fb = favOrder.has(b.code) ? favOrder.get(b.code)! : Number.MAX_SAFE_INTEGER;
        if (fa !== fb) return fa - fb;
        return 0;
      });
  }, [regionStatuses, regionStatusFilter, regionStatusSearch, favorites]);

  const selectedTypeObj = useMemo(
    () => effectiveInstanceTypes.find((t) => t.instance_type === selectedInstanceType),
    [effectiveInstanceTypes, selectedInstanceType]
  );
  const isArmSelected = selectedTypeObj?.arch === 'arm64';
  const selectedOsFamily: 'linux' | 'windows' = useMemo(() => {
    const os = osList.find((o) => o.id === selectedOsId);
    return os?.family === 'windows' ? 'windows' : 'linux';
  }, [osList, selectedOsId]);

  const currentSpotKey = `${accountKey}|${launchRegion}|${selectedOsFamily}`;
  const activeSpotPrices = spotPricesKey === currentSpotKey ? spotPricesMap : {};
  const selectedSpotEntry = advSummary.spot ? activeSpotPrices[selectedInstanceType] : undefined;

  useEffect(() => {
    if (!launchDrawerOpen || !advSummary.spot) return;
    if (spotPricesKey === currentSpotKey && Object.keys(spotPricesMap).length > 0) return;
    let cancelled = false;
    setSpotPricesLoading(true);
    api
      .spotPrices(launchRegion, selectedOsFamily)
      .then((res) => {
        if (cancelled) return;
        setSpotPricesMap(res.prices || {});
        setSpotPricesKey(currentSpotKey);
      })
      .catch(() => {
        // Silently fall back to estimated Spot pricing if DescribeSpotPriceHistory fails
      })
      .finally(() => {
        if (!cancelled) setSpotPricesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [launchDrawerOpen, advSummary.spot, launchRegion, selectedOsFamily, currentSpotKey]);

  const groupedInstanceTypeOptions = useMemo(() => {
    const compareByPrice = (a: InstanceTypeInfo, b: InstanceTypeInfo) => {
      const pa = effectiveMonthlyUsdNum(a, advSummary.spot, activeSpotPrices[a.instance_type]);
      const pb = effectiveMonthlyUsdNum(b, advSummary.spot, activeSpotPrices[b.instance_type]);
      if (pa !== pb) return pa - pb;
      if (a.vcpu !== b.vcpu) return a.vcpu - b.vcpu;
      if (a.memory_gib !== b.memory_gib) return a.memory_gib - b.memory_gib;
      return a.instance_type.localeCompare(b.instance_type);
    };

    const toOption = (it: InstanceTypeInfo) => {
      const priceLabel = estimateMonthlyUsd(it, advSummary.spot, activeSpotPrices[it.instance_type]);
      return {
        value: it.instance_type,
        label: `${it.instance_type} · ${it.vcpu}C${it.memory_gib}G · ${priceLabel} [${it.arch === 'arm64' ? 'ARM' : 'x86'}]`,
      };
    };

    if (instanceTypeSort === 'price_asc') {
      const sorted = [...effectiveInstanceTypes].sort(compareByPrice);
      return [
        {
          label:
            advSummary.spot
              ? lang === 'zh'
                ? '按 Spot 月费从低到高'
                : 'Spot Price: Low to High'
              : lang === 'zh'
                ? '按参考月费从低到高'
                : 'Price: Low to High',
          options: sorted.map(toOption),
        },
      ];
    }

    const groups = new Map<string, InstanceTypeInfo[]>();
    for (const it of effectiveInstanceTypes) {
      const cat = groupCategory(it.instance_type, lang);
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat)!.push(it);
    }
    return Array.from(groups.entries()).map(([label, list]) => ({
      label,
      options: [...list].sort(compareByPrice).map(toOption),
    }));
  }, [effectiveInstanceTypes, lang, advSummary.spot, activeSpotPrices, instanceTypeSort]);

  const instanceTypeSelectProps = useGroupedFavoriteSelectProps(
    'ec2_instance_types',
    groupedInstanceTypeOptions,
    lang
  );

  const osOptions = useMemo(
    () =>
      osList.map((o) => ({
        value: o.id,
        label:
          isArmSelected && o.family === 'windows'
            ? `${o.name} (${lang === 'zh' ? '仅 x86' : 'x86 only'})`
            : o.name,
        disabled: isArmSelected && o.family === 'windows',
      })),
    [osList, isArmSelected, lang]
  );

  const allOsOptions = useMemo(
    () => osList.map((o) => ({ value: o.id, label: o.name })),
    [osList]
  );

  const visibleInstances = useMemo(
    () => (hideTerminated ? instances.filter((i) => i.state !== 'terminated') : instances),
    [instances, hideTerminated]
  );

  const selectedInstances = useMemo(
    () => visibleInstances.filter((i) => selectedKeys.includes(i.instance_id)),
    [visibleInstances, selectedKeys]
  );
  const firstSelected = selectedInstances[0] || null;

  // Apply one-click scenario preset in Launch Drawer
  const applyScenarioPreset = (presetKey: string) => {
    setSelectedPreset(presetKey);
    const curRegion = launchForm.getFieldValue('region') || launchRegion;
    if (presetKey === 'lite') {
      setLaunchMode('general');
      setSelectedInstanceType('t3.micro');
      setSelectedOsId('ubuntu-24.04');
      launchForm.setFieldsValue({
        region: curRegion,
        instance_type: 't3.micro',
        os_id: 'ubuntu-24.04',
        disk_gb: 8,
        count: 1,
        spot: false,
      });
      setAdvSummary((p) => ({ ...p, disk_gb: 8, count: 1, spot: false }));
    } else if (presetKey === 'socks5') {
      setLaunchMode('socks5');
      setSelectedInstanceType('t3.micro');
      setSelectedOsId('ubuntu-24.04');
      launchForm.setFieldsValue({
        region: curRegion,
        instance_type: 't3.micro',
        os_id: 'ubuntu-24.04',
        proxy_username: 'proxyuser',
        proxy_port: 10808,
        disk_gb: 8,
        count: 1,
      });
      setAdvSummary((p) => ({ ...p, disk_gb: 8, count: 1 }));
    } else if (presetKey === 'web') {
      setLaunchMode('general');
      setSelectedInstanceType('c7i-flex.large');
      setSelectedOsId('ubuntu-24.04');
      launchForm.setFieldsValue({
        region: curRegion,
        instance_type: 'c7i-flex.large',
        os_id: 'ubuntu-24.04',
        disk_gb: 20,
        count: 1,
      });
      setAdvSummary((p) => ({ ...p, disk_gb: 20, count: 1 }));
    } else if (presetKey === 'windows') {
      setLaunchMode('general');
      setSelectedInstanceType('c7i-flex.large');
      setSelectedOsId('win-2022-zh');
      launchForm.setFieldsValue({
        region: curRegion,
        instance_type: 'c7i-flex.large',
        os_id: 'win-2022-zh',
        disk_gb: 30,
        count: 1,
      });
      setAdvSummary((p) => ({ ...p, disk_gb: 30, count: 1 }));
    }
  };

  // Handlers
  const handleCheckQuota = async (targetRegion?: string) => {
    const reg = typeof targetRegion === 'string' && targetRegion ? targetRegion : quotaRegion;
    if (reg !== quotaRegion) {
      setQuotaRegion(reg);
    }
    setQuotaLoading(true);
    try {
      const res = await api.checkQuota(reg);
      setQuotas(res.quotas);
      writeSession<Ec2SessionCache>(cacheKey, { quotaRegion: reg, quotas: res.quotas });
      message.success(lang === 'zh' ? `${reg} 配额检测完成` : `Quota checked for ${reg}`);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setQuotaLoading(false);
    }
  };

  const handleSyncInstanceTypes = async () => {
    setSyncingTypes(true);
    try {
      const types = await api.listInstanceTypes(launchRegion);
      if (types.length > 0) {
        setInstanceTypes(types);
        message.success(
          lang === 'zh'
            ? `已同步 ${launchRegion} 共 ${types.length} 种机型`
            : `Synced ${types.length} instance types in ${launchRegion}`
        );
      }
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setSyncingTypes(false);
    }
  };

  const handleLoadKeyPairs = async (targetRegion = launchRegion) => {
    setLoadingKeys(true);
    try {
      const res = await api.listKeyPairs(targetRegion);
      setKeyPairs(res.key_pairs || []);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setLoadingKeys(false);
    }
  };

  const handleCheckInstances = async (targetRegion = listRegion) => {
    setListLoading(true);
    try {
      const res = await api.checkInstances(targetRegion, includeTraffic);
      const nextInstances = res.instances || [];
      const nextEips = res.eips || [];
      setInstances(nextInstances);
      setEips(nextEips);
      setEipBindableInstances(
        nextInstances
          .filter((i) => i.state !== 'terminated' && i.state !== 'shutting-down')
          .map((i) => ({
            instance_id: i.instance_id,
            name: i.name,
            state: i.state,
            public_ip: i.public_ip,
            private_ip: i.private_ip,
            vpc_id: i.vpc_id,
          }))
      );
      setSelectedKeys([]);
      writeSession<Ec2SessionCache>(cacheKey, {
        listRegion: targetRegion,
        instances: nextInstances,
        eips: nextEips,
      });
      message.success(
        lang === 'zh'
          ? `在 ${targetRegion} 检测到 ${nextInstances.length} 台实例、${nextEips.length} 个弹性 IP`
          : `Found ${nextInstances.length} instances & ${nextEips.length} Elastic IPs in ${targetRegion}`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setListLoading(false);
    }
  };

  const handleCheckEips = async (targetRegion = listRegion) => {
    setEipLoading(true);
    try {
      const res = await api.listEips(targetRegion);
      const nextEips = res.eips || [];
      setEips(nextEips);
      setEipBindableInstances(res.instances || []);
      writeSession<Ec2SessionCache>(cacheKey, {
        listRegion: targetRegion,
        eips: nextEips,
      });
      message.success(
        lang === 'zh'
          ? `在 ${targetRegion} 检测到 ${nextEips.length} 个弹性 IP`
          : `Found ${nextEips.length} Elastic IPs in ${targetRegion}`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setEipLoading(false);
    }
  };

  const idleEips = useMemo(() => eips.filter((e) => !e.is_attached), [eips]);

  const effectiveBindableInstances = useMemo<BindableEc2Instance[]>(() => {
    if (eipBindableInstances.length > 0) return eipBindableInstances;
    return instances
      .filter((i) => i.state !== 'terminated' && i.state !== 'shutting-down')
      .map((i) => ({
        instance_id: i.instance_id,
        name: i.name,
        state: i.state,
        public_ip: i.public_ip,
        private_ip: i.private_ip,
        vpc_id: i.vpc_id,
      }));
  }, [eipBindableInstances, instances]);

  // Poll launched instances until running + public_ip assigned
  useEffect(() => {
    if (!launchTracker?.open || !launchTracker.polling) {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    const doPoll = async () => {
      try {
        const res = await api.checkInstances(launchTracker.region, false);
        const matched = (res.instances || []).filter((i) =>
          launchTracker.instanceIds.includes(i.instance_id)
        );
        const allReady =
          matched.length >= launchTracker.instanceIds.length &&
          matched.every((i) => i.state === 'running' && Boolean(i.public_ip));
        setLaunchTracker((prev) =>
          prev
            ? {
                ...prev,
                trackedInstances: matched,
                polling: !allReady,
              }
            : null
        );
        if (allReady) {
          setInstances(res.instances || []);
          writeSession<Ec2SessionCache>(cacheKey, {
            listRegion: launchTracker.region,
            instances: res.instances || [],
          });
        }
      } catch {
        // ignore transient poll errors
      }
    };

    doPoll();
    pollTimerRef.current = window.setInterval(doPoll, 3500);
    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [launchTracker?.open, launchTracker?.polling, launchTracker?.region, cacheKey]);

  const handleLaunch = async (vals: any) => {
    setLaunching(true);
    try {
      const payload = {
        mode: launchMode,
        region: vals.region || launchRegion,
        instance_type: vals.instance_type,
        os_id: vals.os_id,
        auth_type: authType,
        password: vals.password || '',
        key_name: authType === 'key_pair' ? vals.key_name : null,
        proxy_username: vals.proxy_username || '',
        proxy_port: Number(vals.proxy_port || 10808),
        disk_gb: Number(vals.disk_gb || 8),
        count: Number(vals.count || 1),
        userdata: vals.userdata || '',
        instance_name: vals.instance_name || '',
        spot: Boolean(vals.spot),
        ipv6: Boolean(vals.ipv6),
        wavelength: Boolean(vals.wavelength),
        data_disk_type: vals.data_disk_type || null,
        data_disk_gb: vals.data_disk_type ? Number(vals.data_disk_gb || 125) : null,
        data_disk_delete_on_termination:
          vals.data_disk_delete_on_termination !== undefined
            ? Boolean(vals.data_disk_delete_on_termination)
            : true,
      };
      const res = await api.launchInstance(payload);
      message.success(
        lang === 'zh'
          ? `启动请求已提交！实例 ID: ${res.instance_ids.join(', ')}`
          : `Launched! IDs: ${res.instance_ids.join(', ')}`
      );
      setLaunchDrawerOpen(false);
      setActiveTab('instances');
      setListRegion(payload.region);
      setLaunchTracker({
        open: true,
        region: payload.region,
        instanceIds: res.instance_ids,
        amiId: res.ami_id,
        amiName: res.ami_name,
        mode: payload.mode,
        authType: payload.auth_type,
        defaultUser: res.default_user || 'root',
        osFamily: res.os_family || 'linux',
        password: payload.password,
        keyName: payload.key_name,
        proxyUser: payload.proxy_username || 'proxyuser',
        proxyPort: payload.proxy_port || 10808,
        ipv6: payload.ipv6,
        wavelengthNote: res.wavelength_note,
        polling: true,
        trackedInstances: [],
        probeResults: {},
        probingId: null,
      });
      return true;
    } catch (e: any) {
      message.error(e.message);
      return false;
    } finally {
      setLaunching(false);
    }
  };

  const handleScanAll = async (scope: 'popular' | 'all') => {
    setScanLoading(true);
    try {
      const res = await api.scanAllRegions(scope);
      setScanData(res);
      message.success(
        lang === 'zh'
          ? `已扫描 ${res.scanned_regions.length} 个区域：发现 ${res.instances.length} 台活跃实例、${res.orphaned_eips.length} 个未绑定收费 EIP`
          : `Scanned ${res.scanned_regions.length} regions: ${res.instances.length} instances, ${res.orphaned_eips.length} orphaned EIPs`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setScanLoading(false);
    }
  };

  const handlePowerAction = async (
    action: 'start' | 'stop' | 'reboot' | 'terminate',
    releaseEips = false
  ) => {
    if (selectedInstances.length === 0) return;
    setActionBusy(true);
    try {
      const res = await api.instanceAction(
        listRegion,
        selectedInstances.map((i) => i.instance_id),
        action,
        releaseEips
      );
      const releasedNote =
        res.released_eips && res.released_eips.length > 0
          ? lang === 'zh'
            ? `，已同时释放 ${res.released_eips.length} 个弹性 IP`
            : `, released ${res.released_eips.length} EIP(s)`
          : '';
      message.success(`${action.toUpperCase()} (${selectedInstances.length}) OK${releasedNote}`);
      await handleCheckInstances(listRegion);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setActionBusy(false);
    }
  };

  const loadFirewall = async (instanceId: string) => {
    setFwLoading(true);
    try {
      const res = await api.manageEc2Firewall({
        region: listRegion,
        instance_id: instanceId,
        op: 'list',
      });
      const groups = res.security_groups || [];
      setFwGroups(groups);
      setFwSelectedSg((prev) =>
        prev && groups.some((g: any) => g.group_id === prev) ? prev : groups[0]?.group_id
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setFwLoading(false);
    }
  };

  const loadEniIps = async (instanceId: string) => {
    setManageIpsLoading(true);
    try {
      const res = await api.manageIps({
        region: listRegion,
        instance_id: instanceId,
        op: 'list',
      });
      setEniInterfaces(res.interfaces || []);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setManageIpsLoading(false);
    }
  };

  const applyTemplate = (tpl: LaunchTemplate) => {
    setSelectedPreset(undefined);
    setLaunchMode(tpl.mode);
    setAuthType(tpl.auth_type);
    setLaunchRegion(tpl.region);
    setSelectedInstanceType(tpl.instance_type);
    setSelectedOsId(tpl.os_id);
    launchForm.setFieldsValue({
      region: tpl.region,
      instance_type: tpl.instance_type,
      os_id: tpl.os_id,
      auth_type: tpl.auth_type,
      key_name: tpl.key_name || undefined,
      proxy_username: tpl.proxy_username || 'proxyuser',
      proxy_port: tpl.proxy_port || 10808,
      disk_gb: tpl.disk_gb,
      count: tpl.count,
      userdata: tpl.userdata,
      instance_name: tpl.instance_name,
      spot: tpl.spot,
      ipv6: tpl.ipv6,
      wavelength: tpl.wavelength,
      data_disk_type: tpl.data_disk_type || '',
      data_disk_gb: tpl.data_disk_gb || 125,
      data_disk_delete_on_termination: tpl.data_disk_delete_on_termination ?? true,
    });
    setAdvSummary({
      disk_gb: tpl.disk_gb,
      count: tpl.count,
      spot: tpl.spot,
      ipv6: tpl.ipv6,
      wavelength: tpl.wavelength,
      has_userdata: Boolean(tpl.userdata),
      instance_name: tpl.instance_name || '',
      data_disk_type: tpl.data_disk_type || '',
      data_disk_gb: tpl.data_disk_gb || 125,
    });
    setLoadTplOpen(false);
    message.success(lang === 'zh' ? `已加载模板：${tpl.name}` : `Loaded template: ${tpl.name}`);
  };

  const exportText = useMemo(() => {
    return selectedInstances
      .map(
        (i) =>
          `${i.instance_id}\t${i.name || '-'}\t${listRegion}\t${i.instance_type}\t${i.state}\t${i.public_ip || '-'}\t${i.ipv6 || '-'}`
      )
      .join('\n');
  }, [selectedInstances, listRegion]);

  const instanceColumns: ProColumns<Ec2Instance>[] = [
    { title: lang === 'zh' ? '序号' : 'No', width: 56, render: (_, __, idx) => idx + 1 },
    {
      title: lang === 'zh' ? '实例ID' : 'Instance ID',
      dataIndex: 'instance_id',
      render: (_, r) => (
        <Space direction="vertical" size={0}>
          <Typography.Text copyable code>
            {r.instance_id}
          </Typography.Text>
          {r.name && <Typography.Text type="secondary">{r.name}</Typography.Text>}
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '状态' : 'Status',
      dataIndex: 'state',
      render: (_, r) => {
        const map: Record<string, 'success' | 'error' | 'processing' | 'default' | 'warning'> = {
          running: 'success',
          stopped: 'error',
          pending: 'processing',
          stopping: 'warning',
          terminated: 'default',
        };
        return (
          <Space>
            <Badge status={map[r.state] || 'default'} text={r.state} />
            {r.lifecycle === 'spot' && <Tag color="purple">Spot</Tag>}
          </Space>
        );
      },
    },
    {
      title: lang === 'zh' ? '运行时间' : 'Duration',
      dataIndex: 'duration_seconds',
      render: (_, r) => formatDuration(r.duration_seconds, lang),
    },
    {
      title: lang === 'zh' ? '公网IPv4' : 'Public IPv4',
      dataIndex: 'public_ip',
      render: (_, r) =>
        r.public_ip ? (
          <Space>
            <Typography.Text copyable code>
              {r.public_ip}
            </Typography.Text>
            {r.eip_allocation_id && <Tag color="gold">EIP</Tag>}
          </Space>
        ) : (
          '-'
        ),
    },
    {
      title: lang === 'zh' ? '流量 (30天)' : 'Traffic (30d)',
      dataIndex: 'traffic_total_bytes',
      render: (_, r) => (
        <Tooltip
          title={`In: ${formatBytes(r.traffic_in_bytes)} / Out: ${formatBytes(r.traffic_out_bytes)}`}
        >
          <span>{formatBytes(r.traffic_total_bytes)}</span>
        </Tooltip>
      ),
    },
    {
      title: lang === 'zh' ? '机型' : 'Type',
      dataIndex: 'instance_type',
      render: (_, r) => <Tag color="blue">{r.instance_type}</Tag>,
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      width: 170,
      render: (_, r) => (
        <Space size={6}>
          <Button
            size="small"
            type="primary"
            ghost
            icon={<KeyOutlined />}
            onClick={() => openConnectModal(r)}
          >
            {lang === 'zh' ? '连接' : 'Connect'}
          </Button>
          <Button size="small" icon={<EyeOutlined />} onClick={() => setDetailInstance(r)}>
            {lang === 'zh' ? '详情' : 'Details'}
          </Button>
        </Space>
      ),
    },
  ];

  const instanceStateMenuItems: MenuProps['items'] = [
    {
      key: 'start',
      icon: <PlayCircleOutlined />,
      label: lang === 'zh' ? '开机' : 'Start',
      onClick: () => handlePowerAction('start'),
    },
    {
      key: 'stop',
      icon: <PoweroffOutlined />,
      label: lang === 'zh' ? '关机' : 'Stop',
      onClick: () => handlePowerAction('stop'),
    },
    {
      key: 'reboot',
      icon: <ReloadOutlined />,
      label: lang === 'zh' ? '重启' : 'Reboot',
      onClick: () => handlePowerAction('reboot'),
    },
    { type: 'divider' },
    {
      key: 'terminate',
      icon: <DeleteOutlined />,
      label: lang === 'zh' ? '删除' : 'Terminate',
      danger: true,
      onClick: () => {
        const attachedEips = selectedInstances.filter((i) => Boolean(i.eip_allocation_id));
        let releaseEipsFlag = attachedEips.length > 0;
        modal.confirm({
          title:
            lang === 'zh'
              ? `危险操作：确认永久删除（Terminate）所选的 ${selectedInstances.length} 台实例？`
              : `Permanently terminate ${selectedInstances.length} selected instance(s)?`,
          content:
            attachedEips.length > 0 ? (
              <div style={{ marginTop: 10 }}>
                <Checkbox
                  defaultChecked
                  onChange={(e) => {
                    releaseEipsFlag = e.target.checked;
                  }}
                >
                  {lang === 'zh'
                    ? `同时释放绑定的 ${attachedEips.length} 个弹性 IP（${attachedEips
                        .map((i) => i.public_ip || i.eip_allocation_id)
                        .join(', ')}），避免闲置扣费`
                    : `Also release ${attachedEips.length} attached Elastic IP(s) to avoid idle charges`}
                </Checkbox>
              </div>
            ) : undefined,
          okText: lang === 'zh' ? '确认删除' : 'Terminate',
          okButtonProps: { danger: true },
          cancelText: lang === 'zh' ? '取消' : 'Cancel',
          onOk: () => handlePowerAction('terminate', releaseEipsFlag),
        });
      },
    },
  ];

  const moreActionMenuItems: MenuProps['items'] = [
    {
      key: 'reinstall',
      icon: <CloudDownloadOutlined />,
      label: lang === 'zh' ? '重装系统' : 'Reinstall',
      disabled: !firstSelected,
      onClick: () => setReinstallOpen(true),
    },
    {
      key: 'rotate-ip',
      icon: <SwapOutlined />,
      label: lang === 'zh' ? '更换IP' : 'Rotate IP',
      disabled: !firstSelected,
      onClick: () => {
        if (!firstSelected) return;
        const targetId = firstSelected.instance_id;
        modal.confirm({
          title:
            lang === 'zh'
              ? `为 ${targetId} 更换公网 IPv4？（无需关机）`
              : `Rotate public IPv4 for ${targetId}?`,
          okText: lang === 'zh' ? '确认更换' : 'Rotate',
          cancelText: lang === 'zh' ? '取消' : 'Cancel',
          onOk: async () => {
            setActionBusy(true);
            try {
              const res = await api.rotateIp(listRegion, targetId);
              message.success(`New IP: ${res.new_public_ip}`);
              await handleCheckInstances(listRegion);
            } catch (e: any) {
              message.error(e.message);
            } finally {
              setActionBusy(false);
            }
          },
        });
      },
    },
    {
      key: 'reset-password',
      icon: <LockOutlined />,
      label: lang === 'zh' ? '重置密码' : 'Reset Password',
      disabled: !firstSelected,
      onClick: () => {
        if (!firstSelected) return;
        openResetPasswordModal(firstSelected);
      },
    },
    { type: 'divider' },
    {
      key: 'firewall',
      icon: <SafetyCertificateOutlined />,
      label: lang === 'zh' ? '防火墙' : 'Firewall',
      disabled: !firstSelected,
      onClick: async () => {
        if (!firstSelected) return;
        setFwOpen(true);
        await loadFirewall(firstSelected.instance_id);
      },
    },
    {
      key: 'allocate-eip',
      icon: <GlobalOutlined />,
      label: lang === 'zh' ? '分配弹性IP' : 'Allocate EIP',
      disabled: !firstSelected,
      onClick: () => {
        if (!firstSelected) return;
        const targetId = firstSelected.instance_id;
        modal.confirm({
          title:
            lang === 'zh'
              ? `分配一个新的弹性 IP 并绑定到 ${targetId}？`
              : `Allocate and associate a new Elastic IP to ${targetId}?`,
          okText: lang === 'zh' ? '确认分配' : 'Allocate',
          cancelText: lang === 'zh' ? '取消' : 'Cancel',
          onOk: async () => {
            setActionBusy(true);
            try {
              const res = await api.allocateEip(listRegion, targetId);
              message.success(`EIP: ${res.public_ip} (${res.allocation_id})`);
              await handleCheckInstances(listRegion);
            } catch (e: any) {
              message.error(e.message);
            } finally {
              setActionBusy(false);
            }
          },
        });
      },
    },
    {
      key: 'manage-ips',
      icon: <ApiOutlined />,
      label: lang === 'zh' ? '管理多IP' : 'Manage IPs',
      disabled: !firstSelected,
      onClick: async () => {
        if (!firstSelected) return;
        setManageIpsOpen(true);
        await loadEniIps(firstSelected.instance_id);
      },
    },
    {
      key: 'create-aga',
      icon: <CloudUploadOutlined />,
      label: lang === 'zh' ? '创建AGA' : 'Create AGA',
      disabled: !firstSelected,
      onClick: () => {
        setAgaResult(null);
        setAgaOpen(true);
      },
    },
    { type: 'divider' },
    {
      key: 'rename',
      icon: <EditOutlined />,
      label: lang === 'zh' ? '修改名称' : 'Change Name',
      disabled: selectedInstances.length === 0,
      onClick: () => setRenameOpen(true),
    },
    {
      key: 'win-pwd',
      icon: <WindowsOutlined />,
      label: lang === 'zh' ? '获取Windows密码' : 'Windows Password',
      disabled: !firstSelected,
      onClick: async () => {
        setWinPwdResult(null);
        setWinPwdOpen(true);
        try {
          const res = await api.listManagedKeys(listRegion);
          setManagedKeys(res.managed_keys || []);
        } catch {
          setManagedKeys([]);
        }
      },
    },
    {
      key: 'protect',
      icon: <SafetyCertificateOutlined />,
      label: lang === 'zh' ? '防误删保护' : 'Protection',
      disabled: !firstSelected,
      onClick: async () => {
        if (!firstSelected) return;
        setProtectOpen(true);
        setProtectLoading(true);
        try {
          const res = await api.terminationProtection(listRegion, firstSelected.instance_id);
          setProtectEnabled(res.protected);
        } catch (e: any) {
          message.error(e.message);
        } finally {
          setProtectLoading(false);
        }
      },
    },
    {
      key: 'userdata',
      icon: <CodeOutlined />,
      label: lang === 'zh' ? '编辑UserData' : 'Edit UserData',
      disabled: !firstSelected,
      onClick: async () => {
        if (!firstSelected) return;
        try {
          const res = await api.getUserData(listRegion, firstSelected.instance_id);
          setUserDataInitial(res.userdata || '');
          setUserDataOpen(true);
        } catch (e: any) {
          message.error(e.message);
        }
      },
    },
    {
      key: 'export',
      icon: <ExportOutlined />,
      label: lang === 'zh' ? '导出' : 'Export',
      disabled: selectedInstances.length === 0,
      onClick: () => setExportOpen(true),
    },
  ];

  return (
    <>
      {/* Independent Account Selector Bar for EC2 (shared across Instances / Quota & Regions / Scan / Launch) */}
      <ProCard bordered size="small" style={{ marginBottom: 12 }}>
        <Space wrap style={{ width: '100%', justifyContent: 'space-between', alignItems: 'center' }}>
          <Space wrap size={10}>
            <Space size={6}>
              <UserOutlined style={{ color: '#52c41a' }} />
              <Typography.Text strong>
                {lang === 'zh' ? '当前账户' : 'Account'}
              </Typography.Text>
            </Space>
            <AccountSelect
              accounts={accounts}
              value={activeAccount?.id}
              onChange={(id) => onSelectAccount(id)}
              lang={lang}
              onManageAccounts={onManageAccounts}
              style={{ width: isMobile ? '100%' : 280, minWidth: isMobile ? 220 : 280 }}
            />
          </Space>
          {activeAccount && (
            <Space wrap size={8}>
              {accountProfile?.account_type === 'free_plan' && (
                <Tag color="purple" style={{ margin: 0 }}>
                  {lang === 'zh'
                    ? `AWS Free Plan · 仅显示可用地区 (${effectiveRegions.length})`
                    : `AWS Free Plan · ${effectiveRegions.length} allowed region(s)`}
                </Tag>
              )}
              {accountProfile?.account_type === 'scp_restricted' && allowedEc2RegionCodes.length > 0 && (
                <Tag color="orange" style={{ margin: 0 }}>
                  {lang === 'zh'
                    ? `SCP 受限 · 仅显示可用地区 (${effectiveRegions.length})`
                    : `SCP Restricted · ${effectiveRegions.length} region(s)`}
                </Tag>
              )}
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {activeAccount.account_id
                  ? `Account ${activeAccount.account_id}`
                  : activeAccount.access_key_preview}
                {activeAccount.note ? ` · ${activeAccount.note}` : ''}
              </Typography.Text>
            </Space>
          )}
        </Space>
      </ProCard>

      <ProCard
        bordered
        tabs={{
          activeKey: activeTab,
          onChange: (k) => setActiveTab(k as 'instances' | 'eips' | 'quota' | 'scan'),
          tabBarExtraContent:
            activeTab === 'instances' ? (
              <Space size={8} wrap>
                <Dropdown
                  disabled={selectedInstances.length === 0 || actionBusy}
                  trigger={['click']}
                  menu={{ items: instanceStateMenuItems }}
                >
                  <Button
                    size={isMobile ? 'small' : 'middle'}
                    disabled={selectedInstances.length === 0}
                    loading={actionBusy}
                  >
                    <Space size={4}>
                      <span>{lang === 'zh' ? '实例状态' : 'Instance State'}</span>
                      <DownOutlined style={{ fontSize: 11 }} />
                    </Space>
                  </Button>
                </Dropdown>
                <Dropdown
                  disabled={selectedInstances.length === 0 || actionBusy}
                  trigger={['click']}
                  menu={{ items: moreActionMenuItems }}
                >
                  <Button
                    size={isMobile ? 'small' : 'middle'}
                    disabled={selectedInstances.length === 0}
                    loading={actionBusy}
                  >
                    <Space size={4}>
                      <span>{lang === 'zh' ? '更多' : 'More'}</span>
                      <DownOutlined style={{ fontSize: 11 }} />
                    </Space>
                  </Button>
                </Dropdown>
                <Button
                  type="primary"
                  size={isMobile ? 'small' : 'middle'}
                  icon={<RocketOutlined />}
                  onClick={() => {
                    setLaunchRegion(listRegion);
                    launchForm.setFieldValue('region', listRegion);
                    setLaunchDrawerOpen(true);
                    if (authType === 'key_pair') {
                      handleLoadKeyPairs(listRegion);
                    }
                  }}
                >
                  {lang === 'zh' ? '启动实例' : 'Launch Instance'}
                </Button>
              </Space>
            ) : null,
          items: [
            {
              key: 'instances',
              label: (
                <Space size={6}>
                  <DesktopOutlined />
                  <span>{lang === 'zh' ? '实例管理' : 'Instances'}</span>
                </Space>
              ),
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                    <Space wrap style={{ width: isMobile ? '100%' : undefined }}>
                      <Select
                        {...regionSelectProps}
                        value={listRegion}
                        onChange={setListRegion}
                        style={{ width: isMobile ? '100%' : 320, minWidth: isMobile ? 220 : 320 }}
                      />
                      <Button
                        type="primary"
                        icon={<SearchOutlined />}
                        loading={listLoading}
                        onClick={() => handleCheckInstances()}
                      >
                        {lang === 'zh' ? '检查实例' : 'Check Instances'}
                      </Button>
                    </Space>
                    <Space wrap size={16}>
                      <Space size={6}>
                        <Switch checked={includeTraffic} onChange={setIncludeTraffic} size="small" />
                        <Typography.Text type="secondary">
                          {lang === 'zh' ? '含流量统计' : 'Traffic'}
                        </Typography.Text>
                      </Space>
                      <Space size={6}>
                        <Switch checked={hideTerminated} onChange={setHideTerminated} size="small" />
                        <Typography.Text type="secondary">
                          {lang === 'zh' ? '隐藏已终止' : 'Hide Terminated'}
                        </Typography.Text>
                      </Space>
                    </Space>
                  </Space>

                  {idleEips.length > 0 && (
                    <Alert
                      type="warning"
                      showIcon
                      message={
                        lang === 'zh'
                          ? `当前区域检测到 ${idleEips.length} 个未绑定的闲置弹性 IP（按 $0.005/小时 计费），建议及时清理。`
                          : `${idleEips.length} unassociated Elastic IP(s) detected in this region ($0.005/hr each).`
                      }
                      action={
                        <Button size="small" type="link" onClick={() => setActiveTab('eips')}>
                          {lang === 'zh' ? '前往弹性 IP 管理' : 'Manage Elastic IPs'}
                        </Button>
                      }
                    />
                  )}

                  <ProTable<Ec2Instance>
                    rowKey="instance_id"
                    columns={instanceColumns}
                    dataSource={visibleInstances}
                    loading={listLoading}
                    scroll={{ x: 'max-content' }}
                    search={false}
                    options={false}
                    pagination={{ pageSize: 20, hideOnSinglePage: true }}
                    rowSelection={{
                      selectedRowKeys: selectedKeys,
                      onChange: setSelectedKeys,
                    }}
                    tableAlertRender={false}
                    locale={{
                      emptyText: lang === 'zh' ? '请选择区域并点击「检查实例」，或点击右上角「启动实例」' : 'Select a region and click Check, or Launch a new instance',
                    }}
                  />
                </Space>
              ),
            },
            {
              key: 'eips',
              label: (
                <Space size={6}>
                  <GlobalOutlined />
                  <span>{lang === 'zh' ? '弹性 IP' : 'Elastic IPs'}</span>
                  {idleEips.length > 0 && (
                    <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                      {idleEips.length} {lang === 'zh' ? '闲置' : 'Idle'}
                    </Tag>
                  )}
                </Space>
              ),
              children: (
                <ElasticIpPanel
                  lang={lang}
                  region={listRegion}
                  onRegionChange={setListRegion}
                  regions={effectiveRegions}
                  eips={eips}
                  bindableInstances={effectiveBindableInstances}
                  loading={eipLoading}
                  onRefresh={handleCheckEips}
                />
              ),
            },
            {
              key: 'quota',
              label: (
                <Space size={6}>
                  <ThunderboltOutlined />
                  <span>{lang === 'zh' ? '配额与地区' : 'Quota & Regions'}</span>
                </Space>
              ),
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  {/* 1. EC2 Service Quotas */}
                  <div ref={quotaCardRef}>
                    <ProCard
                      bordered
                      headerBordered
                      size="small"
                      title={lang === 'zh' ? 'EC2 配额测试' : 'EC2 Quota Check'}
                      extra={
                        quotas.length > 0 ? (
                          <Tag color="blue">{quotaRegion}</Tag>
                        ) : null
                      }
                    >
                      <Space direction="vertical" size={12} style={{ width: '100%' }}>
                        <Space wrap>
                          <Select
                            {...quotaRegionSelectProps}
                            value={quotaRegion}
                            onChange={setQuotaRegion}
                            loading={regionStatusLoading && !regionStatuses}
                            style={{ width: isMobile ? '100%' : 320, minWidth: isMobile ? 220 : 320 }}
                          />
                          <Button
                            type="primary"
                            icon={<ThunderboltOutlined />}
                            loading={quotaLoading}
                            onClick={() => handleCheckQuota()}
                          >
                            {lang === 'zh' ? '测试配额' : 'Check Quota'}
                          </Button>
                        </Space>
                        <ProTable<QuotaItem>
                          rowKey="code"
                          size="small"
                          scroll={{ x: 'max-content' }}
                          search={false}
                          options={false}
                          pagination={false}
                          loading={quotaLoading}
                          dataSource={quotas}
                          locale={{
                            emptyText:
                              lang === 'zh'
                                ? '请选择区域并点击「测试配额」，或在下方地区列表中点击「查配额」'
                                : 'Select a region and click Check Quota, or click Check Quota from the region list below',
                          }}
                          columns={[
                            {
                              title: 'Code',
                              dataIndex: 'code',
                              width: 130,
                              render: (_, r) => <Typography.Text code>{r.code}</Typography.Text>,
                            },
                            { title: lang === 'zh' ? '配额名称' : 'Quota Name', dataIndex: 'name' },
                            {
                              title: lang === 'zh' ? '配额值' : 'Value',
                              dataIndex: 'value',
                              width: 120,
                              render: (_, r) =>
                                r.value !== null ? (
                                  <Tag color={r.value >= 32 ? 'green' : r.value > 0 ? 'blue' : 'red'}>
                                    {r.value}
                                  </Tag>
                                ) : (
                                  <Tooltip title={r.error}>
                                    <Tag color="red">N/A</Tag>
                                  </Tooltip>
                                ),
                            },
                            { title: lang === 'zh' ? '单位' : 'Unit', dataIndex: 'unit', width: 120 },
                          ]}
                        />
                      </Space>
                    </ProCard>
                  </div>

                  {/* 2. AWS Region Opt-In Management */}
                  <ProCard
                    bordered
                    headerBordered
                    size="small"
                    title={
                      <Space size={8}>
                        <GlobalOutlined />
                        <span>{lang === 'zh' ? '地区管理' : 'Region Management'}</span>
                      </Space>
                    }
                    subTitle={
                      lang === 'zh'
                        ? '列出已开启与未开启的 AWS 地区，支持一键开启/关闭选装地区与收藏置顶'
                        : 'View enabled and disabled AWS regions, opt-in/opt-out regions, and favorite to pin'
                    }
                    extra={
                      <Button
                        size="small"
                        icon={<ReloadOutlined />}
                        loading={regionStatusLoading}
                        onClick={() => handleLoadRegionStatuses(false)}
                      >
                        {lang === 'zh' ? '刷新状态' : 'Refresh'}
                      </Button>
                    }
                  >
                    <Space direction="vertical" size={12} style={{ width: '100%' }}>
                      {regionStatuses?.source === 'ec2_fallback' && (
                        <Alert
                          type="warning"
                          showIcon
                          message={
                            lang === 'zh'
                              ? '当前 IAM 权限不支持 account:ListRegions，已自动降级为 EC2 只读展示；开启/关闭地区需补充 account:EnableRegion / DisableRegion 权限。'
                              : 'Fell back to EC2 DescribeRegions (read-only). Enable/Disable requires account:EnableRegion / DisableRegion permissions.'
                          }
                        />
                      )}

                      <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                        <Space wrap size={8}>
                          <Segmented
                            value={regionStatusFilter}
                            onChange={(v) => setRegionStatusFilter(v as 'all' | 'enabled' | 'disabled')}
                            options={[
                              {
                                value: 'all',
                                label:
                                  lang === 'zh'
                                    ? `全部 (${regionStatuses?.summary.total ?? 0})`
                                    : `All (${regionStatuses?.summary.total ?? 0})`,
                              },
                              {
                                value: 'enabled',
                                label:
                                  lang === 'zh'
                                    ? `已开启 (${regionStatuses?.summary.enabled ?? 0})`
                                    : `Enabled (${regionStatuses?.summary.enabled ?? 0})`,
                              },
                              {
                                value: 'disabled',
                                label:
                                  lang === 'zh'
                                    ? `未开启 (${regionStatuses?.summary.disabled ?? 0})`
                                    : `Disabled (${regionStatuses?.summary.disabled ?? 0})`,
                              },
                            ]}
                          />
                          {(regionStatuses?.summary.transitioning ?? 0) > 0 && (
                            <Tag color="processing">
                              {lang === 'zh'
                                ? `处理中 ${regionStatuses?.summary.transitioning}`
                                : `Transitioning ${regionStatuses?.summary.transitioning}`}
                            </Tag>
                          )}
                        </Space>
                        <Input.Search
                          allowClear
                          size="small"
                          value={regionStatusSearch}
                          onChange={(e) => setRegionStatusSearch(e.target.value)}
                          placeholder={lang === 'zh' ? '搜索地区名称或代码...' : 'Search region name or code...'}
                          style={{ width: isMobile ? '100%' : 220 }}
                        />
                      </Space>

                      <ProTable<RegionStatusItem>
                        rowKey="code"
                        size="small"
                        scroll={{ x: 'max-content' }}
                        search={false}
                        options={false}
                        loading={regionStatusLoading}
                        dataSource={filteredRegionStatuses}
                        pagination={{
                          pageSize: 12,
                          showSizeChanger: true,
                          pageSizeOptions: [12, 20, 50],
                          hideOnSinglePage: true,
                        }}
                        locale={{
                          emptyText:
                            lang === 'zh'
                              ? '暂无匹配的地区，请点击右上角「刷新状态」获取 AWS 地区列表'
                              : 'No matching regions. Click Refresh to load AWS regions.',
                        }}
                        columns={[
                          {
                            title: lang === 'zh' ? '收藏' : 'Fav',
                            width: 58,
                            align: 'center',
                            render: (_, r) => {
                              const fav = isFavorite(r.code);
                              return (
                                <Tooltip
                                  title={
                                    fav
                                      ? lang === 'zh'
                                        ? '取消收藏'
                                        : 'Unfavorite'
                                      : lang === 'zh'
                                        ? '收藏并置顶'
                                        : 'Favorite & pin'
                                  }
                                >
                                  <Button
                                    type="text"
                                    size="small"
                                    icon={
                                      fav ? (
                                        <StarFilled style={{ color: '#faad14' }} />
                                      ) : (
                                        <StarOutlined style={{ opacity: 0.45 }} />
                                      )
                                    }
                                    onClick={() => toggleFavorite(r.code)}
                                  />
                                </Tooltip>
                              );
                            },
                          },
                          {
                            title: lang === 'zh' ? '地区' : 'Region',
                            dataIndex: 'code',
                            render: (_, r) => (
                              <Space size={8}>
                                <span>{r.flag}</span>
                                <span>{lang === 'zh' ? r.name_zh : r.name_en}</span>
                                <Typography.Text code>{r.code}</Typography.Text>
                              </Space>
                            ),
                          },
                          {
                            title: lang === 'zh' ? '状态' : 'Status',
                            dataIndex: 'opt_status',
                            width: 150,
                            render: (_, r) => {
                              if (r.opt_status === 'ENABLED_BY_DEFAULT') {
                                return (
                                  <Badge
                                    status="success"
                                    text={lang === 'zh' ? '默认开启' : 'Enabled (Default)'}
                                  />
                                );
                              }
                              if (r.opt_status === 'ENABLED') {
                                return (
                                  <Badge
                                    status="success"
                                    text={lang === 'zh' ? '已开启 (选装)' : 'Enabled (Opt-in)'}
                                  />
                                );
                              }
                              if (r.opt_status === 'ENABLING') {
                                return (
                                  <Badge
                                    status="processing"
                                    text={lang === 'zh' ? '开启中...' : 'Enabling...'}
                                  />
                                );
                              }
                              if (r.opt_status === 'DISABLING') {
                                return (
                                  <Badge
                                    status="warning"
                                    text={lang === 'zh' ? '关闭中...' : 'Disabling...'}
                                  />
                                );
                              }
                              return (
                                <Badge
                                  status="default"
                                  text={lang === 'zh' ? '未开启' : 'Disabled'}
                                />
                              );
                            },
                          },
                          {
                            title: lang === 'zh' ? '操作' : 'Action',
                            valueType: 'option',
                            width: 220,
                            render: (_, r) => {
                              const busy = regionActionBusy === r.code;
                              if (r.enabled) {
                                const actions: React.ReactNode[] = [
                                  <Button
                                    key="quota"
                                    type="link"
                                    size="small"
                                    onClick={() => {
                                      handleCheckQuota(r.code);
                                      quotaCardRef.current?.scrollIntoView({
                                        behavior: 'smooth',
                                        block: 'nearest',
                                      });
                                    }}
                                  >
                                    {lang === 'zh' ? '查配额' : 'Quota'}
                                  </Button>,
                                  <Button
                                    key="inst"
                                    type="link"
                                    size="small"
                                    onClick={async () => {
                                      setActiveTab('instances');
                                      setListRegion(r.code);
                                      await handleCheckInstances(r.code);
                                    }}
                                  >
                                    {lang === 'zh' ? '查实例' : 'Instances'}
                                  </Button>,
                                ];
                                if (r.can_disable) {
                                  actions.push(
                                    <Popconfirm
                                      key="disable"
                                      title={
                                        lang === 'zh'
                                          ? `确认关闭选装地区 ${r.code}？`
                                          : `Disable opt-in region ${r.code}?`
                                      }
                                      description={
                                        lang === 'zh'
                                          ? '请确认该地区已无运行中资源，AWS 后台关闭通常需要数分钟。'
                                          : 'Ensure no active resources remain. AWS takes a few minutes to disable.'
                                      }
                                      onConfirm={() => handleToggleRegionOptIn(r.code, 'disable')}
                                    >
                                      <Button type="link" size="small" danger loading={busy}>
                                        {lang === 'zh' ? '关闭' : 'Disable'}
                                      </Button>
                                    </Popconfirm>
                                  );
                                }
                                return actions;
                              }

                              if (r.can_enable) {
                                return [
                                  <Popconfirm
                                    key="enable"
                                    title={
                                      lang === 'zh'
                                        ? `确认开启选装地区 ${r.name_zh} (${r.code})？`
                                        : `Enable opt-in region ${r.name_en} (${r.code})?`
                                    }
                                    description={
                                      lang === 'zh'
                                        ? '向 AWS 提交开启请求后通常需要 2–10 分钟生效，期间可点击右上角刷新进度。'
                                        : 'Enabling a region usually takes 2–10 minutes on AWS.'
                                    }
                                    onConfirm={() => handleToggleRegionOptIn(r.code, 'enable')}
                                  >
                                    <Button type="primary" ghost size="small" loading={busy}>
                                      {lang === 'zh' ? '开启地区' : 'Enable Region'}
                                    </Button>
                                  </Popconfirm>,
                                ];
                              }

                              return [
                                <Typography.Text key="wait" type="secondary">
                                  {lang === 'zh' ? 'AWS 处理中...' : 'Processing...'}
                                </Typography.Text>,
                              ];
                            },
                          },
                        ]}
                      />
                    </Space>
                  </ProCard>
                </Space>
              ),
            },
            {
              key: 'scan',
              label: (
                <Space size={6}>
                  <RadarChartOutlined />
                  <span>{lang === 'zh' ? '全区扫描' : 'Multi-Region Scan'}</span>
                </Space>
              ),
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  <Space wrap>
                    <Button
                      type="primary"
                      icon={<RadarChartOutlined />}
                      loading={scanLoading}
                      onClick={() => handleScanAll('popular')}
                    >
                      {lang === 'zh' ? '扫描常用区域 (11区)' : 'Scan Popular Regions'}
                    </Button>
                    <Button
                      icon={<GlobalOutlined />}
                      loading={scanLoading}
                      onClick={() => handleScanAll('all')}
                    >
                      {lang === 'zh' ? '扫描全部已启用区域' : 'Scan All Regions'}
                    </Button>
                  </Space>

                  {!scanData ? (
                    <Alert
                      type="info"
                      showIcon
                      message={
                        lang === 'zh'
                          ? '并发扫描多个 AWS 区域，汇总所有未终止的 EC2 实例与未绑定实例的收费弹性 IP，防止遗忘闲置资源扣光赠金。'
                          : 'Concurrently scans multiple AWS regions to find all active instances and unassociated paid EIPs.'
                      }
                    />
                  ) : (
                    <Space direction="vertical" size={16} style={{ width: '100%' }}>
                      {scanData.orphaned_eips.length > 0 && (
                        <Alert
                          type="warning"
                          showIcon
                          icon={<WarningOutlined />}
                          message={
                            lang === 'zh'
                              ? `发现 ${scanData.orphaned_eips.length} 个未绑定实例的弹性 IP（AWS 按小时计费），建议及时释放！`
                              : `Found ${scanData.orphaned_eips.length} unassociated Elastic IP(s)!`
                          }
                          description={
                            <ProTable<OrphanedEipItem>
                              rowKey={(r) => `${r.region}-${r.allocation_id}`}
                              size="small"
                              search={false}
                              options={false}
                              pagination={false}
                              scroll={{ x: 'max-content' }}
                              dataSource={scanData.orphaned_eips}
                              columns={[
                                { title: lang === 'zh' ? '区域' : 'Region', dataIndex: 'region', render: (_, r) => <Tag>{r.region}</Tag> },
                                { title: 'Allocation ID', dataIndex: 'allocation_id', render: (_, r) => <Typography.Text code>{r.allocation_id}</Typography.Text> },
                                { title: 'Public IP', dataIndex: 'public_ip', render: (_, r) => <Typography.Text copyable code>{r.public_ip}</Typography.Text> },
                                {
                                  title: lang === 'zh' ? '操作' : 'Action',
                                  valueType: 'option',
                                  render: (_, r) => [
                                    <Popconfirm
                                      key="rel"
                                      title={lang === 'zh' ? `确认释放 ${r.public_ip} (${r.region})？` : `Release ${r.public_ip}?`}
                                      onConfirm={async () => {
                                        try {
                                          await api.releaseEip(r.region, r.allocation_id);
                                          message.success(lang === 'zh' ? 'EIP 已释放' : 'EIP released');
                                          setScanData((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  orphaned_eips: prev.orphaned_eips.filter(
                                                    (x) => x.allocation_id !== r.allocation_id
                                                  ),
                                                }
                                              : null
                                          );
                                        } catch (e: any) {
                                          message.error(e.message);
                                        }
                                      }}
                                    >
                                      <Button size="small" danger>
                                        {lang === 'zh' ? '释放 EIP' : 'Release EIP'}
                                      </Button>
                                    </Popconfirm>,
                                  ],
                                },
                              ]}
                            />
                          }
                        />
                      )}

                      <ProTable<ScannedInstanceItem>
                        rowKey={(r) => `${r.region}-${r.instance_id}`}
                        size="small"
                        scroll={{ x: 'max-content' }}
                        search={false}
                        options={false}
                        pagination={{ pageSize: 15, hideOnSinglePage: true }}
                        dataSource={scanData.instances}
                        locale={{
                          emptyText:
                            lang === 'zh'
                              ? `已扫描 ${scanData.scanned_regions.length} 个区域，未发现运行中或已停止的 EC2 实例`
                              : `Scanned ${scanData.scanned_regions.length} regions, no active instances found`,
                        }}
                        columns={[
                          { title: lang === 'zh' ? '区域' : 'Region', dataIndex: 'region', render: (_, r) => <Tag color="geekblue">{r.region}</Tag> },
                          {
                            title: lang === 'zh' ? '实例ID' : 'Instance',
                            dataIndex: 'instance_id',
                            render: (_, r) => (
                              <Space direction="vertical" size={0}>
                                <Typography.Text copyable code>{r.instance_id}</Typography.Text>
                                {r.name && <Typography.Text type="secondary">{r.name}</Typography.Text>}
                              </Space>
                            ),
                          },
                          {
                            title: lang === 'zh' ? '状态' : 'State',
                            dataIndex: 'state',
                            render: (_, r) => (
                              <Badge
                                status={r.state === 'running' ? 'success' : r.state === 'stopped' ? 'error' : 'processing'}
                                text={r.state}
                              />
                            ),
                          },
                          { title: lang === 'zh' ? '机型' : 'Type', dataIndex: 'instance_type', render: (_, r) => <Tag color="blue">{r.instance_type}</Tag> },
                          {
                            title: 'IPv4',
                            dataIndex: 'public_ip',
                            render: (_, r) => (r.public_ip ? <Typography.Text copyable code>{r.public_ip}</Typography.Text> : '-'),
                          },
                          {
                            title: lang === 'zh' ? '运行时长' : 'Duration',
                            dataIndex: 'duration_seconds',
                            render: (_, r) => formatDuration(r.duration_seconds, lang),
                          },
                          {
                            title: lang === 'zh' ? '操作' : 'Action',
                            valueType: 'option',
                            render: (_, r) => [
                              <Button
                                key="go"
                                size="small"
                                onClick={async () => {
                                  setActiveTab('instances');
                                  setListRegion(r.region);
                                  await handleCheckInstances(r.region);
                                }}
                              >
                                {lang === 'zh' ? '切换管理' : 'Manage'}
                              </Button>,
                              <Popconfirm
                                key="term"
                                title={lang === 'zh' ? `确认删除 ${r.region} 的 ${r.instance_id}？` : `Terminate ${r.instance_id}?`}
                                onConfirm={async () => {
                                  try {
                                    await api.instanceAction(r.region, [r.instance_id], 'terminate');
                                    message.success(`Terminated ${r.instance_id}`);
                                    setScanData((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            instances: prev.instances.filter((x) => x.instance_id !== r.instance_id),
                                          }
                                        : null
                                    );
                                  } catch (e: any) {
                                    message.error(e.message);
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
                </Space>
              ),
            },
          ],
        }}
      />

      {/* DrawerForm: Simplified One-Click EC2 Launch */}
      <DrawerForm
        open={launchDrawerOpen}
        onOpenChange={setLaunchDrawerOpen}
        form={launchForm}
        width={isMobile ? '100%' : 760}
        title={
          <Space size={8} wrap>
            <span>{lang === 'zh' ? '启动 EC2 实例' : 'Launch EC2 Instance'}</span>
            {activeAccount && (
              <Tag icon={<UserOutlined />} color="blue" style={{ margin: 0 }}>
                {activeAccount.name}
              </Tag>
            )}
          </Space>
        }
        drawerProps={{
          destroyOnClose: false,
          extra: (
            <Space>
              <Button size="small" icon={<FolderOpenOutlined />} onClick={() => setLoadTplOpen(true)}>
                {lang === 'zh' ? '模板' : 'Load'}
              </Button>
              <ModalForm
                title={lang === 'zh' ? '保存为模板' : 'Save as Template'}
                trigger={
                  <Button size="small" icon={<SaveOutlined />}>
                    {lang === 'zh' ? '存模板' : 'Save'}
                  </Button>
                }
                onFinish={async (vals: any) => {
                  try {
                    const cur = launchForm.getFieldsValue();
                    await api.saveTemplate({
                      name: vals.name,
                      mode: launchMode,
                      region: cur.region || launchRegion,
                      instance_type: cur.instance_type || 't3.micro',
                      os_id: cur.os_id || 'ubuntu-24.04',
                      auth_type: authType,
                      key_name: cur.key_name || null,
                      proxy_username: cur.proxy_username || 'proxyuser',
                      proxy_port: Number(cur.proxy_port || 10808),
                      disk_gb: Number(cur.disk_gb || 8),
                      count: Number(cur.count || 1),
                      userdata: cur.userdata || '',
                      instance_name: cur.instance_name || '',
                      spot: Boolean(cur.spot),
                      ipv6: Boolean(cur.ipv6),
                      wavelength: Boolean(cur.wavelength),
                      data_disk_type: cur.data_disk_type || null,
                      data_disk_gb: cur.data_disk_type ? Number(cur.data_disk_gb || 125) : null,
                      data_disk_delete_on_termination:
                        cur.data_disk_delete_on_termination !== undefined
                          ? Boolean(cur.data_disk_delete_on_termination)
                          : true,
                    });
                    const list = await api.listTemplates();
                    setTemplates(list);
                    message.success(lang === 'zh' ? '模板已保存' : 'Template saved');
                    return true;
                  } catch (e: any) {
                    message.error(e.message);
                    return false;
                  }
                }}
              >
                <ProFormText
                  name="name"
                  label={lang === 'zh' ? '模板名称' : 'Template Name'}
                  placeholder="e.g. Singapore Ubuntu Proxy"
                  rules={[{ required: true }]}
                />
              </ModalForm>
            </Space>
          ),
        }}
        initialValues={{
          region: initRegion,
          instance_type: 't3.micro',
          os_id: 'ubuntu-24.04',
          auth_type: 'password',
          proxy_username: 'proxyuser',
          proxy_port: 10808,
          disk_gb: 8,
          count: 1,
          spot: false,
          ipv6: false,
          wavelength: false,
          data_disk_type: '',
          data_disk_gb: 125,
          data_disk_delete_on_termination: true,
          ...(cached.formDraft || {}),
          password: generatePassword(16),
        }}
        onValuesChange={(changed, allValues) => {
          // Desensitize: never persist password to sessionStorage
          const { password: _omit, ...safeDraft } = allValues;
          writeSession<Ec2SessionCache>(cacheKey, { formDraft: safeDraft });

          if (changed.instance_type) {
            setSelectedInstanceType(changed.instance_type);
            setSelectedPreset(undefined);
            // If switched to ARM64 while Windows is selected, auto-switch to Ubuntu 24.04
            const info = effectiveInstanceTypes.find((t) => t.instance_type === changed.instance_type);
            const curOs = osList.find((o) => o.id === allValues.os_id);
            if (info?.arch === 'arm64' && curOs?.family === 'windows') {
              launchForm.setFieldValue('os_id', 'ubuntu-24.04');
              setSelectedOsId('ubuntu-24.04');
              message.info(
                lang === 'zh'
                  ? 'ARM64 机型不支持 Windows，已自动切换为 Ubuntu 24.04'
                  : 'Switched OS to Ubuntu 24.04 for ARM64 instance'
              );
            }
          }
          if (changed.os_id) {
            setSelectedOsId(changed.os_id);
            setSelectedPreset(undefined);
            const os = osList.find((o) => o.id === changed.os_id);
            if (os && Number(allValues.disk_gb || 8) < os.min_disk_gb) {
              launchForm.setFieldValue('disk_gb', os.min_disk_gb);
              message.info(
                lang === 'zh'
                  ? `${os.name} 至少需要 ${os.min_disk_gb}GB 磁盘，已自动调整`
                  : `Adjusted minimum disk to ${os.min_disk_gb}GB for ${os.name}`
              );
            }
          }
          if (changed.data_disk_type !== undefined) {
            const dt = String(changed.data_disk_type || '');
            if ((dt === 'st1' || dt === 'sc1') && Number(allValues.data_disk_gb || 0) < 125) {
              launchForm.setFieldValue('data_disk_gb', 125);
            } else if (dt === 'gp3' && Number(allValues.data_disk_gb || 0) < 8) {
              launchForm.setFieldValue('data_disk_gb', 20);
            }
          }
          setAdvSummary({
            disk_gb: Number(launchForm.getFieldValue('disk_gb') || 8),
            count: Number(launchForm.getFieldValue('count') || 1),
            spot: Boolean(launchForm.getFieldValue('spot')),
            ipv6: Boolean(launchForm.getFieldValue('ipv6')),
            wavelength: Boolean(launchForm.getFieldValue('wavelength')),
            has_userdata: Boolean(launchForm.getFieldValue('userdata')),
            instance_name: launchForm.getFieldValue('instance_name') || '',
            data_disk_type: String(launchForm.getFieldValue('data_disk_type') || ''),
            data_disk_gb: Number(launchForm.getFieldValue('data_disk_gb') || 125),
          });
        }}
        submitter={{
          searchConfig: {
            submitText: lang === 'zh' ? '立即启动实例' : 'Launch Now',
            resetText: lang === 'zh' ? '取消' : 'Cancel',
          },
          submitButtonProps: {
            type: 'primary',
            icon: <RocketOutlined />,
            loading: launching,
          },
        }}
        onFinish={handleLaunch}
      >
        {/* Step 1: One-Click Scenario Presets */}
        <div style={{ marginBottom: 12 }}>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
            {lang === 'zh' ? '快捷场景预设（一键填充推荐配置）' : 'Quick Scenario Presets'}
          </Typography.Text>
          <CheckCard.Group
            size="small"
            value={selectedPreset}
            onChange={(val) => {
              if (typeof val === 'string') applyScenarioPreset(val);
            }}
            style={{ width: '100%' }}
          >
            <Row gutter={[12, 12]}>
              <Col xs={12} sm={6} style={{ display: 'flex' }}>
                <CheckCard
                  value="lite"
                  title={lang === 'zh' ? '轻量测试' : 'Lite / Test'}
                  description="t3.micro · Ubuntu 24.04 · 8GB (~$8/mo)"
                  style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                />
              </Col>
              <Col xs={12} sm={6} style={{ display: 'flex' }}>
                <CheckCard
                  value="socks5"
                  title={lang === 'zh' ? '一键 Socks5' : 'Socks5 Proxy'}
                  description="t3.micro · Ubuntu · 自动部署代理"
                  style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                />
              </Col>
              <Col xs={12} sm={6} style={{ display: 'flex' }}>
                <CheckCard
                  value="web"
                  title={lang === 'zh' ? '通用建站' : 'General Web'}
                  description="c7i-flex.large · 2C4G · 20GB (~$62/mo)"
                  style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                />
              </Col>
              <Col xs={12} sm={6} style={{ display: 'flex' }}>
                <CheckCard
                  value="windows"
                  title={lang === 'zh' ? 'Windows 桌面' : 'Windows RDP'}
                  description="c7i-flex.large · Win2022 中文 · 30GB"
                  style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                />
              </Col>
            </Row>
          </CheckCard.Group>
        </div>

        {/* Step 2: Mode Segmented */}
        <div style={{ marginBottom: 16 }}>
          <Segmented
            value={launchMode}
            onChange={(v) => setLaunchMode(v as 'general' | 'http' | 'socks5')}
            options={[
              { label: lang === 'zh' ? '通用服务器' : 'General', value: 'general' },
              { label: lang === 'zh' ? '一键 HTTP 代理' : 'HTTP Proxy', value: 'http' },
              { label: lang === 'zh' ? '一键 Socks5 代理' : 'Socks5 Proxy', value: 'socks5' },
            ]}
          />
        </div>

        {/* Step 3: Essential 4 Core Fields */}
        <Row gutter={16}>
          <Col xs={24} sm={12}>
            <ProFormSelect
              name="region"
              label={lang === 'zh' ? '1. 区域' : '1. Region'}
              options={regionSelectProps.options as any}
              showSearch
              rules={[{ required: true }]}
              fieldProps={{
                filterOption: regionSelectProps.filterOption,
                optionRender: regionSelectProps.optionRender,
                onChange: (val: string) => {
                  setLaunchRegion(val);
                  if (authType === 'key_pair') handleLoadKeyPairs(val);
                },
              }}
            />
          </Col>
          <Col xs={24} sm={12}>
            <ProFormSelect
              name="os_id"
              label={lang === 'zh' ? '2. 操作系统' : '2. OS Image'}
              options={osOptions}
              showSearch
              rules={[{ required: true }]}
              fieldProps={{ optionFilterProp: 'label' }}
            />
          </Col>
        </Row>

        <Row gutter={16}>
          <Col xs={24}>
            <ProFormSelect
              name="instance_type"
              label={
                <Space size={8} wrap>
                  <span>
                    {advSummary.spot
                      ? lang === 'zh'
                        ? '3. 实例机型（Spot 实时参考月费）'
                        : '3. Instance Type (Live Spot Est.)'
                      : lang === 'zh'
                        ? '3. 实例机型（按需参考月费）'
                        : '3. Instance Type (On-Demand Est.)'}
                  </span>
                  {selectedTypeObj && (
                    <Tag color={isArmSelected ? 'purple' : 'blue'} style={{ margin: 0 }}>
                      {selectedTypeObj.arch}
                    </Tag>
                  )}
                  {advSummary.spot && (
                    spotPricesLoading ? (
                      <Tag color="purple" style={{ margin: 0 }}>
                        {lang === 'zh' ? '获取 Spot 实价…' : 'Loading Spot…'}
                      </Tag>
                    ) : selectedSpotEntry ? (
                      <Tooltip
                        title={
                          lang === 'zh'
                            ? `基于 AWS ${launchRegion} (${selectedOsFamily === 'windows' ? 'Windows' : 'Linux'}) 实时 Spot 报价 × 730h，最低可用区 ${selectedSpotEntry.cheapest_az}`
                            : `Live AWS Spot price in ${launchRegion} × 730h (cheapest AZ: ${selectedSpotEntry.cheapest_az})`
                        }
                      >
                        <Tag color="purple" style={{ margin: 0 }}>
                          Spot {formatUsdMonthly(selectedSpotEntry.min_monthly)} ($
                          {selectedSpotEntry.min_hourly.toFixed(4)}/h)
                        </Tag>
                      </Tooltip>
                    ) : (
                      <Tag color="purple" style={{ margin: 0 }}>
                        {lang === 'zh' ? 'Spot 估算价' : 'Spot Est.'}
                      </Tag>
                    )
                  )}
                  <Segmented
                    size="small"
                    value={instanceTypeSort}
                    onChange={(v) => setInstanceTypeSort(v as 'family' | 'price_asc')}
                    options={[
                      { label: lang === 'zh' ? '按系列' : 'By Family', value: 'family' },
                      { label: lang === 'zh' ? '价格从低到高' : 'Price ↑', value: 'price_asc' },
                    ]}
                  />
                  {isFreeTierRestricted ? (
                    <Tag color="purple" style={{ margin: 0 }}>
                      {lang === 'zh'
                        ? `Free Tier 仅限 ${effectiveInstanceTypes.length} 款机型`
                        : `Free Tier (${effectiveInstanceTypes.length} types)`}
                    </Tag>
                  ) : (
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto' }}
                      icon={<SyncOutlined spin={syncingTypes} />}
                      onClick={handleSyncInstanceTypes}
                    >
                      {lang === 'zh' ? '同步当前区域全部机型' : 'Sync All Region Types'}
                    </Button>
                  )}
                </Space>
              }
              showSearch
              rules={[{ required: true }]}
              fieldProps={{
                options: instanceTypeSelectProps.options,
                filterOption: instanceTypeSelectProps.filterOption,
                optionRender: instanceTypeSelectProps.optionRender,
              }}
            />
          </Col>
        </Row>

        <Row gutter={16}>
          {authType === 'password' ? (
            <Col xs={24} sm={launchMode === 'general' ? 24 : 12}>
              <ProFormText
                name="password"
                label={lang === 'zh' ? '4. 登录密码（root / Administrator）' : '4. Login Password'}
                rules={[{ required: true }]}
                fieldProps={{
                  addonAfter: (
                    <Tooltip title={lang === 'zh' ? '重新生成随机密码' : 'Generate random password'}>
                      <Button
                        type="text"
                        size="small"
                        icon={<ReloadOutlined />}
                        onClick={() => launchForm.setFieldValue('password', generatePassword(16))}
                      />
                    </Tooltip>
                  ),
                }}
              />
            </Col>
          ) : (
            <Col xs={24} sm={launchMode === 'general' ? 24 : 12}>
              <ProFormSelect
                name="key_name"
                label={
                  <Space>
                    <span>{lang === 'zh' ? '4. 登录密钥对' : '4. Key Pair'}</span>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto' }}
                      onClick={() => handleLoadKeyPairs(launchRegion)}
                      loading={loadingKeys}
                    >
                      {lang === 'zh' ? '刷新' : 'Refresh'}
                    </Button>
                    <ModalForm
                      title={lang === 'zh' ? `新建密钥对 (${launchRegion})` : `Create Key Pair (${launchRegion})`}
                      initialValues={{ save_to_panel: true }}
                      trigger={
                        <Button type="link" size="small" style={{ padding: 0, height: 'auto' }} icon={<PlusOutlined />}>
                          {lang === 'zh' ? '新建' : 'New'}
                        </Button>
                      }
                      onFinish={async (vals: any) => {
                        try {
                          const res = await api.createKeyPair(
                            launchRegion,
                            vals.key_name,
                            vals.save_to_panel !== false
                          );
                          const blob = new Blob([res.key_material], { type: 'application/x-pem-file' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = `${res.key_name}.pem`;
                          a.click();
                          URL.revokeObjectURL(url);
                          message.success(
                            lang === 'zh'
                              ? `已创建密钥对 ${res.key_name}，已下载 .pem${res.managed_id ? ' 并加密托管到面板' : ''}`
                              : `Created ${res.key_name} and downloaded .pem`
                          );
                          await handleLoadKeyPairs(launchRegion);
                          launchForm.setFieldValue('key_name', res.key_name);
                          return true;
                        } catch (e: any) {
                          message.error(e.message);
                          return false;
                        }
                      }}
                    >
                      <ProFormText name="key_name" label={lang === 'zh' ? '密钥对名称' : 'Key Pair Name'} rules={[{ required: true }]} />
                      <ProFormSwitch
                        name="save_to_panel"
                        label={
                          lang === 'zh'
                            ? '同时加密托管私钥到面板（后续解密 Windows 密码免粘贴）'
                            : 'Encrypt & store private key in panel'
                        }
                      />
                    </ModalForm>
                  </Space>
                }
                rules={[{ required: true }]}
                options={keyPairs.map((k) => ({ label: k.key_name, value: k.key_name }))}
                fieldProps={{ loading: loadingKeys }}
              />
            </Col>
          )}

          {(launchMode === 'http' || launchMode === 'socks5') && (
            <>
              <Col xs={12} sm={6}>
                <ProFormText
                  name="proxy_username"
                  label={lang === 'zh' ? '代理用户名' : 'Proxy User'}
                  rules={[{ required: true }]}
                />
              </Col>
              <Col xs={12} sm={6}>
                <ProFormDigit
                  name="proxy_port"
                  label={lang === 'zh' ? '代理端口' : 'Proxy Port'}
                  min={1}
                  max={65535}
                  rules={[{ required: true }]}
                />
              </Col>
            </>
          )}
        </Row>

        {/* Step 4: Collapsible Advanced Options with Live Summary Tags */}
        <Collapse
          size="small"
          style={{ marginTop: 4 }}
          items={[
            {
              key: 'advanced',
              label: (
                <Space wrap size={6}>
                  <SettingOutlined />
                  <span>{lang === 'zh' ? '高级选项' : 'Advanced Options'}</span>
                  <Tag>
                    {advSummary.disk_gb} GB gp3 (~${(advSummary.disk_gb * 0.08).toFixed(2)}/mo)
                  </Tag>
                  {advSummary.data_disk_type && (
                    <Tag color="geekblue">
                      +{advSummary.data_disk_gb} GB {advSummary.data_disk_type}
                    </Tag>
                  )}
                  <Tag>{advSummary.count} {lang === 'zh' ? '台' : 'x'}</Tag>
                  <Tag color={authType === 'key_pair' ? 'blue' : 'default'}>
                    {authType === 'key_pair' ? (lang === 'zh' ? '密钥对' : 'KeyPair') : lang === 'zh' ? '密码登录' : 'Password'}
                  </Tag>
                  {advSummary.spot && <Tag color="purple">Spot</Tag>}
                  {advSummary.ipv6 && <Tag color="cyan">IPv6</Tag>}
                  {advSummary.wavelength && <Tag color="gold">Wavelength</Tag>}
                  {advSummary.has_userdata && <Tag color="green">UserData</Tag>}
                </Space>
              ),
              children: (
                <div style={{ paddingTop: 8 }}>
                  <Row gutter={16}>
                    <Col xs={24} sm={7}>
                      <ProFormRadio.Group
                        name="auth_type"
                        label={lang === 'zh' ? '认证方式' : 'Auth Mode'}
                        options={[
                          { label: lang === 'zh' ? '密码' : 'Password', value: 'password' },
                          { label: lang === 'zh' ? '密钥对' : 'Key Pair', value: 'key_pair' },
                        ]}
                        fieldProps={{
                          onChange: (e) => {
                            const v = e.target.value;
                            setAuthType(v);
                            if (v === 'key_pair') handleLoadKeyPairs(launchRegion);
                          },
                        }}
                      />
                    </Col>
                    <Col xs={14} sm={7}>
                      <ProFormDigit
                        name="disk_gb"
                        label={lang === 'zh' ? '系统盘 (GB)' : 'Root Disk (GB)'}
                        min={8}
                        max={16384}
                        fieldProps={{
                          style: { width: '100%' },
                          addonAfter: `~$${(advSummary.disk_gb * 0.08).toFixed(2)}/mo`,
                        }}
                      />
                    </Col>
                    <Col xs={10} sm={3}>
                      <ProFormDigit
                        name="count"
                        label={lang === 'zh' ? '数量' : 'Count'}
                        min={1}
                        max={20}
                        fieldProps={{ style: { width: '100%' } }}
                      />
                    </Col>
                    <Col xs={24} sm={7}>
                      <ProFormText name="instance_name" label={lang === 'zh' ? '实例名称' : 'Name'} placeholder="sg-node-01" />
                    </Col>
                  </Row>
                  <Space size={24} wrap style={{ marginBottom: 12 }}>
                    <Tooltip
                      title={
                        !spotAllowed
                          ? lang === 'zh'
                            ? 'AWS Free Plan 账户不支持 Spot 实例'
                            : 'Spot instances are not supported on AWS Free Plan accounts'
                          : undefined
                      }
                    >
                      <span>
                        <ProFormSwitch
                          name="spot"
                          disabled={!spotAllowed}
                          label={
                            !spotAllowed
                              ? lang === 'zh'
                                ? 'Spot 抢占式（Free Plan 不支持）'
                                : 'Spot Instance (Unavailable)'
                              : lang === 'zh'
                                ? 'Spot 抢占式（省 60%+）'
                                : 'Spot Instance'
                          }
                        />
                      </span>
                    </Tooltip>
                    <ProFormSwitch name="ipv6" label={lang === 'zh' ? 'IPv6 双栈（自动配通）' : 'IPv6 Dualstack'} />
                    <ProFormSwitch name="wavelength" label="Wavelength" />
                  </Space>

                  {/* Optional Additional EBS Data Disk (st1 / sc1 / gp3; off by default) */}
                  <Row gutter={16} align="top">
                    <Col xs={24} sm={advSummary.data_disk_type ? 11 : 24}>
                      <ProFormSelect
                        name="data_disk_type"
                        label={lang === 'zh' ? '附加数据盘（默认不添加）' : 'Additional Data Disk (Optional)'}
                        allowClear={false}
                        options={[
                          {
                            value: '',
                            label: lang === 'zh' ? '不添加数据盘（默认）' : 'None (Default)',
                          },
                          {
                            value: 'st1',
                            label:
                              lang === 'zh'
                                ? 'st1 吞吐优化型 HDD（最低 125GB · ~$0.045/GB/月）'
                                : 'st1 Throughput Optimized HDD (min 125GB · ~$0.045/GB/mo)',
                          },
                          {
                            value: 'sc1',
                            label:
                              lang === 'zh'
                                ? 'sc1 冷数据 HDD（最低 125GB · ~$0.015/GB/月）'
                                : 'sc1 Cold HDD (min 125GB · ~$0.015/GB/mo)',
                          },
                          {
                            value: 'gp3',
                            label:
                              lang === 'zh'
                                ? 'gp3 通用型 SSD（最低 8GB · ~$0.08/GB/月）'
                                : 'gp3 General Purpose SSD (min 8GB · ~$0.08/GB/mo)',
                          },
                        ]}
                      />
                    </Col>
                    {advSummary.data_disk_type && (
                      <>
                        <Col xs={15} sm={8}>
                          <ProFormDigit
                            name="data_disk_gb"
                            label={lang === 'zh' ? '数据盘容量 (GB)' : 'Data Disk Size (GB)'}
                            min={advSummary.data_disk_type === 'gp3' ? 8 : 125}
                            max={16384}
                            fieldProps={{
                              style: { width: '100%' },
                              addonAfter: `~$${(
                                advSummary.data_disk_gb *
                                (advSummary.data_disk_type === 'sc1'
                                  ? 0.015
                                  : advSummary.data_disk_type === 'st1'
                                    ? 0.045
                                    : 0.08)
                              ).toFixed(2)}/mo`,
                            }}
                            extra={
                              advSummary.data_disk_type === 'st1' || advSummary.data_disk_type === 'sc1'
                                ? lang === 'zh'
                                  ? 'AWS 要求最低 125 GB'
                                  : 'AWS min 125 GB'
                                : undefined
                            }
                          />
                        </Col>
                        <Col xs={9} sm={5}>
                          <ProFormSwitch
                            name="data_disk_delete_on_termination"
                            label={lang === 'zh' ? '随实例删除' : 'Delete on Terminate'}
                          />
                        </Col>
                      </>
                    )}
                  </Row>
                  {advSummary.data_disk_type && (
                    <Alert
                      type="info"
                      showIcon
                      style={{ marginBottom: 12 }}
                      message={
                        lang === 'zh'
                          ? '附加数据盘将挂载至 /dev/sdf（Linux Nitro 实例识别为 /dev/nvme1n1，开机后格式化挂载即可；Windows 请在磁盘管理中联机初始化）。'
                          : 'Attached as /dev/sdf (/dev/nvme1n1 on Linux Nitro; initialize in Disk Management on Windows).'
                      }
                    />
                  )}
                  <ProFormTextArea
                    name="userdata"
                    label={lang === 'zh' ? '附加开机脚本 (UserData，可选)' : 'Extra UserData (Optional)'}
                    placeholder="#!/bin/bash"
                    fieldProps={{ rows: 3 }}
                  />
                </div>
              ),
            },
          ]}
        />
      </DrawerForm>

      {/* Modal: Launch Progress & One-Click Connect / Proxy Probe */}
      <Modal
        open={Boolean(launchTracker?.open)}
        onCancel={() =>
          setLaunchTracker((prev) => (prev ? { ...prev, open: false, polling: false } : null))
        }
        width={isMobile ? 'calc(100vw - 16px)' : 780}
        title={
          launchTracker
            ? lang === 'zh'
              ? `实例启动进度与连接信息 (${launchTracker.region})`
              : `Launch Progress & Connect Info (${launchTracker.region})`
            : ''
        }
        footer={[
          <Button
            key="close"
            type="primary"
            onClick={() =>
              setLaunchTracker((prev) => (prev ? { ...prev, open: false, polling: false } : null))
            }
          >
            {lang === 'zh' ? '关闭' : 'Close'}
          </Button>,
        ]}
      >
        {launchTracker && (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Steps
              size="small"
              current={!launchTracker.polling && launchTracker.trackedInstances.length > 0 ? 2 : 1}
              items={[
                { title: lang === 'zh' ? '已提交 AWS 启动' : 'Submitted' },
                {
                  title: launchTracker.polling
                    ? lang === 'zh'
                      ? '轮询等待分配公网 IP...'
                      : 'Polling for Public IP...'
                    : lang === 'zh'
                      ? '已运行并分配公网 IP'
                      : 'Running & IP Assigned',
                },
                { title: lang === 'zh' ? '复制连接 / 探测端口' : 'Connect & Probe' },
              ]}
            />

            {launchTracker.wavelengthNote && (
              <Alert type="info" showIcon message={launchTracker.wavelengthNote} />
            )}

            <ProTable<Ec2Instance>
              rowKey="instance_id"
              size="small"
              search={false}
              options={false}
              pagination={false}
              scroll={{ x: 'max-content' }}
              loading={launchTracker.polling && launchTracker.trackedInstances.length === 0}
              dataSource={
                launchTracker.trackedInstances.length > 0
                  ? launchTracker.trackedInstances
                  : launchTracker.instanceIds.map((id) => ({
                      instance_id: id,
                      name: '',
                      state: 'pending',
                      instance_type: '',
                      public_ip: '',
                      private_ip: '',
                      ipv6: '',
                      launch_time: '',
                      duration_seconds: 0,
                      availability_zone: '',
                      vpc_id: '',
                      subnet_id: '',
                      key_name: '',
                      platform: '',
                      lifecycle: '',
                      network_interface_id: '',
                    }))
              }
              columns={[
                {
                  title: 'Instance ID',
                  dataIndex: 'instance_id',
                  render: (_, r) => <Typography.Text copyable code>{r.instance_id}</Typography.Text>,
                },
                {
                  title: lang === 'zh' ? '状态' : 'State',
                  dataIndex: 'state',
                  render: (_, r) => (
                    <Badge status={r.state === 'running' ? 'success' : 'processing'} text={r.state} />
                  ),
                },
                {
                  title: 'IPv4 / IPv6',
                  render: (_, r) => (
                    <Space direction="vertical" size={2}>
                      {r.public_ip ? <Typography.Text copyable code>{r.public_ip}</Typography.Text> : '-'}
                      {r.ipv6 && <Typography.Text copyable code style={{ fontSize: 11 }}>{r.ipv6}</Typography.Text>}
                    </Space>
                  ),
                },
                {
                  title: lang === 'zh' ? '快捷连接 / 代理链接' : 'Quick Connect',
                  render: (_, r) => {
                    if (!r.public_ip) return <Typography.Text type="secondary">等待分配...</Typography.Text>;
                    const sshUser =
                      launchTracker.authType === 'password' && launchTracker.osFamily === 'linux'
                        ? 'root'
                        : launchTracker.defaultUser;
                    const sshCmd =
                      launchTracker.authType === 'key_pair' && launchTracker.keyName
                        ? `ssh -i ${launchTracker.keyName}.pem ${sshUser}@${r.public_ip}`
                        : `ssh ${sshUser}@${r.public_ip}`;
                    const proxyUrl =
                      launchTracker.mode === 'http' || launchTracker.mode === 'socks5'
                        ? `${launchTracker.mode}://${launchTracker.proxyUser}:${launchTracker.password}@${r.public_ip}:${launchTracker.proxyPort}`
                        : null;
                    const probe = launchTracker.probeResults[r.instance_id];

                    return (
                      <Space direction="vertical" size={4}>
                        {launchTracker.osFamily === 'linux' ? (
                          <Typography.Text copyable={{ text: sshCmd }} code>
                            {sshCmd}
                          </Typography.Text>
                        ) : (
                          <Typography.Text copyable code>
                            RDP: {r.public_ip}:3389 (Administrator)
                          </Typography.Text>
                        )}
                        {launchTracker.authType === 'password' && launchTracker.password && (
                          <Typography.Text copyable={{ text: launchTracker.password }} type="secondary">
                            {lang === 'zh' ? '密码：' : 'Password: '}
                            <code>{launchTracker.password}</code>
                          </Typography.Text>
                        )}
                        {proxyUrl && (
                          <Typography.Text copyable={{ text: proxyUrl }} code>
                            {proxyUrl}
                          </Typography.Text>
                        )}
                        <Space>
                          <Button
                            size="small"
                            loading={launchTracker.probingId === r.instance_id}
                            onClick={async () => {
                              setLaunchTracker((prev) =>
                                prev ? { ...prev, probingId: r.instance_id } : null
                              );
                              try {
                                const isProxy =
                                  launchTracker.mode === 'http' || launchTracker.mode === 'socks5';
                                const pr = await api.probeConnectivity({
                                  host: r.public_ip,
                                  port: isProxy
                                    ? launchTracker.proxyPort
                                    : launchTracker.osFamily === 'windows'
                                      ? 3389
                                      : 22,
                                  mode:
                                    launchTracker.mode === 'http'
                                      ? 'http'
                                      : launchTracker.mode === 'socks5'
                                        ? 'socks5'
                                        : 'tcp',
                                  username: launchTracker.proxyUser,
                                  password: launchTracker.password,
                                });
                                setLaunchTracker((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        probingId: null,
                                        probeResults: { ...prev.probeResults, [r.instance_id]: pr },
                                      }
                                    : null
                                );
                              } catch (e: any) {
                                message.error(e.message);
                                setLaunchTracker((prev) =>
                                  prev ? { ...prev, probingId: null } : null
                                );
                              }
                            }}
                          >
                            {launchTracker.mode === 'http' || launchTracker.mode === 'socks5'
                              ? lang === 'zh'
                                ? '探测代理连通性'
                                : 'Probe Proxy'
                              : lang === 'zh'
                                ? '探测端口连通性'
                                : 'Probe Port'}
                          </Button>
                          {probe && (
                            <Tag color={probe.ok ? 'success' : 'warning'}>{probe.message}</Tag>
                          )}
                        </Space>
                      </Space>
                    );
                  },
                },
              ]}
            />
          </Space>
        )}
      </Modal>

      {/* Modal: EC2 Firewall / Security Group Rules */}
      <Modal
        open={fwOpen}
        onCancel={() => setFwOpen(false)}
        footer={null}
        width={isMobile ? 'calc(100vw - 16px)' : 880}
        title={
          lang === 'zh'
            ? `EC2 防火墙 / 安全组管理 (${firstSelected?.instance_id})`
            : `EC2 Firewall / Security Groups (${firstSelected?.instance_id})`
        }
      >
        {(() => {
          const activeSg = fwGroups.find((g) => g.group_id === fwSelectedSg) || fwGroups[0];
          const quickAdd = async (proto: string, port: number, desc: string) => {
            if (!firstSelected || !activeSg) return;
            setFwLoading(true);
            try {
              await api.manageEc2Firewall({
                region: listRegion,
                instance_id: firstSelected.instance_id,
                op: 'add_rule',
                group_id: activeSg.group_id,
                protocol: proto,
                from_port: port,
                to_port: port,
                cidr: 'both',
                description: desc,
              });
              message.success(lang === 'zh' ? `已放行 ${desc} (${port}/${proto.toUpperCase()})` : `Opened ${port}/${proto}`);
              await loadFirewall(firstSelected.instance_id);
            } catch (e: any) {
              message.error(e.message);
            } finally {
              setFwLoading(false);
            }
          };

          return (
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
              {!fwLoading && fwGroups.length === 0 && (
                <Alert
                  type="warning"
                  showIcon
                  message={
                    firstSelected?.state === 'terminated'
                      ? lang === 'zh'
                        ? '该实例状态为已终止 (terminated)，AWS 已自动解绑其安全组，无法配置防火墙规则。请选择运行中或已停止的实例。'
                        : 'This instance is terminated and has no attached security groups.'
                      : lang === 'zh'
                        ? '未检测到该实例绑定的安全组，请点击刷新重试。'
                        : 'No security groups found for this instance.'
                  }
                />
              )}
              <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                <Space wrap>
                  <Select
                    style={{ width: isMobile ? '100%' : 280, minWidth: isMobile ? 200 : 280 }}
                    value={activeSg?.group_id}
                    onChange={setFwSelectedSg}
                    options={fwGroups.map((g) => ({
                      value: g.group_id,
                      label: `${g.group_name} (${g.group_id})`,
                    }))}
                  />
                  <Button
                    icon={<ReloadOutlined />}
                    loading={fwLoading}
                    onClick={() => firstSelected && loadFirewall(firstSelected.instance_id)}
                  >
                    {lang === 'zh' ? '刷新' : 'Refresh'}
                  </Button>
                </Space>

                <Popconfirm
                  title={
                    lang === 'zh'
                      ? '一键放行该安全组的全部入站端口（IPv4 0.0.0.0/0 + IPv6 ::/0）？'
                      : 'Open all inbound ports (IPv4 & IPv6)?'
                  }
                  disabled={!activeSg}
                  onConfirm={async () => {
                    if (!firstSelected || !activeSg) return;
                    setFwLoading(true);
                    try {
                      await api.manageEc2Firewall({
                        region: listRegion,
                        instance_id: firstSelected.instance_id,
                        op: 'open_all',
                        group_id: activeSg.group_id,
                      });
                      message.success(lang === 'zh' ? '已一键放行全部入站端口' : 'Opened all inbound ports');
                      await loadFirewall(firstSelected.instance_id);
                    } catch (e: any) {
                      message.error(e.message);
                    } finally {
                      setFwLoading(false);
                    }
                  }}
                >
                  <Button type="primary" danger loading={fwLoading} disabled={!activeSg}>
                    {lang === 'zh' ? '一键放行全部端口' : 'Open All Ports'}
                  </Button>
                </Popconfirm>
              </Space>

              <Space wrap>
                <Typography.Text type="secondary">
                  {lang === 'zh' ? '快捷放行常用端口：' : 'Quick Presets:'}
                </Typography.Text>
                <Button size="small" disabled={!activeSg} onClick={() => quickAdd('tcp', 22, 'SSH')}>+ SSH (22)</Button>
                <Button size="small" disabled={!activeSg} onClick={() => quickAdd('tcp', 80, 'HTTP')}>+ HTTP (80)</Button>
                <Button size="small" disabled={!activeSg} onClick={() => quickAdd('tcp', 443, 'HTTPS')}>+ HTTPS (443)</Button>
                <Button size="small" disabled={!activeSg} onClick={() => quickAdd('tcp', 3389, 'RDP')}>+ RDP (3389)</Button>
              </Space>

              <ProCard bordered title={lang === 'zh' ? '放行固定端口 / 端口段' : 'Add Custom Port Rule'}>
                <ProForm
                  form={fwForm}
                  layout={isMobile ? 'vertical' : 'inline'}
                  initialValues={{ protocol: 'tcp', from_port: 8080, to_port: 8080, cidr: 'both' }}
                  submitter={{
                    searchConfig: { submitText: lang === 'zh' ? '添加规则' : 'Add Rule' },
                    resetButtonProps: { style: { display: 'none' } },
                    submitButtonProps: { loading: fwLoading, disabled: !activeSg, icon: <PlusOutlined /> },
                  }}
                  onFinish={async (vals: any) => {
                    if (!firstSelected || !activeSg) return;
                    setFwLoading(true);
                    try {
                      await api.manageEc2Firewall({
                        region: listRegion,
                        instance_id: firstSelected.instance_id,
                        op: 'add_rule',
                        group_id: activeSg.group_id,
                        protocol: vals.protocol,
                        from_port: vals.protocol === 'all' ? undefined : Number(vals.from_port),
                        to_port:
                          vals.protocol === 'all'
                            ? undefined
                            : Number(vals.to_port || vals.from_port),
                        cidr: vals.cidr || 'both',
                        description: vals.description || '',
                      });
                      message.success(lang === 'zh' ? '入站规则已添加' : 'Rule added');
                      await loadFirewall(firstSelected.instance_id);
                    } catch (e: any) {
                      message.error(e.message);
                    } finally {
                      setFwLoading(false);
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
                  <ProFormText name="cidr" label={lang === 'zh' ? '来源' : 'CIDR'} width="sm" placeholder="both / 0.0.0.0/0 / ::/0 / IP" />
                  <ProFormText name="description" label={lang === 'zh' ? '备注' : 'Note'} width="xs" />
                </ProForm>
              </ProCard>

              <ProTable
                rowKey="id"
                size="small"
                loading={fwLoading}
                search={false}
                options={false}
                pagination={false}
                scroll={{ x: 'max-content' }}
                dataSource={activeSg?.rules || []}
                locale={{ emptyText: lang === 'zh' ? '该安全组暂无入站规则' : 'No inbound rules' }}
                columns={[
                  {
                    title: lang === 'zh' ? '协议' : 'Protocol',
                    dataIndex: 'protocol',
                    width: 90,
                    render: (_, r: any) => (
                      <Tag color={r.protocol === 'all' ? 'volcano' : 'blue'}>
                        {String(r.protocol).toUpperCase()}
                      </Tag>
                    ),
                  },
                  {
                    title: lang === 'zh' ? '端口范围' : 'Port Range',
                    width: 130,
                    render: (_, r: any) => {
                      if (r.raw_protocol === '-1') return <Tag color="volcano">ALL (0-65535)</Tag>;
                      if (r.from_port === r.to_port) return <Tag>{r.from_port}</Tag>;
                      return <Tag>{`${r.from_port} - ${r.to_port}`}</Tag>;
                    },
                  },
                  {
                    title: lang === 'zh' ? '来源 CIDR' : 'Source CIDR',
                    dataIndex: 'cidr',
                    render: (_, r: any) => (
                      <Space>
                        <Typography.Text code>{r.cidr}</Typography.Text>
                        {r.is_ipv6 && <Tag color="purple">IPv6</Tag>}
                      </Space>
                    ),
                  },
                  { title: lang === 'zh' ? '备注' : 'Description', dataIndex: 'description', render: (_, r: any) => r.description || '-' },
                  {
                    title: lang === 'zh' ? '操作' : 'Action',
                    valueType: 'option',
                    width: 80,
                    render: (_, r: any) => [
                      <Popconfirm
                        key="del"
                        title={lang === 'zh' ? '确认删除该入站规则？' : 'Revoke this rule?'}
                        onConfirm={async () => {
                          if (!firstSelected || !activeSg) return;
                          setFwLoading(true);
                          try {
                            await api.manageEc2Firewall({
                              region: listRegion,
                              instance_id: firstSelected.instance_id,
                              op: 'revoke_rule',
                              group_id: activeSg.group_id,
                              protocol: r.raw_protocol,
                              from_port: r.from_port,
                              to_port: r.to_port,
                              cidr: r.cidr,
                              is_ipv6: r.is_ipv6,
                            });
                            message.success(lang === 'zh' ? '规则已删除' : 'Rule revoked');
                            await loadFirewall(firstSelected.instance_id);
                          } catch (e: any) {
                            message.error(e.message);
                          } finally {
                            setFwLoading(false);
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
          );
        })()}
      </Modal>

      {/* Modal: Termination Protection */}
      <Modal
        open={protectOpen}
        onCancel={() => setProtectOpen(false)}
        footer={null}
        title={
          lang === 'zh'
            ? `实例防误删保护 (${firstSelected?.instance_id})`
            : `Termination Protection (${firstSelected?.instance_id})`
        }
      >
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message={
              lang === 'zh'
                ? '开启 AWS DisableApiTermination 后，即使误点「删除 (Terminate)」也会被 AWS 拒绝，直到手动关闭保护。'
                : 'When enabled, AWS blocks TerminateInstances API calls until protection is disabled.'
            }
          />
          <Space>
            <Typography.Text strong>
              {lang === 'zh' ? '当前防误删保护状态：' : 'Protection Enabled:'}
            </Typography.Text>
            <Switch
              checked={protectEnabled}
              loading={protectLoading}
              onChange={async (checked) => {
                if (!firstSelected) return;
                setProtectLoading(true);
                try {
                  const res = await api.terminationProtection(listRegion, firstSelected.instance_id, checked);
                  setProtectEnabled(res.protected);
                  message.success(
                    checked
                      ? lang === 'zh'
                        ? '已开启防误删保护'
                        : 'Termination protection enabled'
                      : lang === 'zh'
                        ? '已关闭防误删保护'
                        : 'Termination protection disabled'
                  );
                } catch (e: any) {
                  message.error(e.message);
                } finally {
                  setProtectLoading(false);
                }
              }}
            />
            <Tag color={protectEnabled ? 'green' : 'default'}>
              {protectEnabled ? (lang === 'zh' ? '已保护' : 'Protected') : lang === 'zh' ? '未保护' : 'Unprotected'}
            </Tag>
          </Space>
        </Space>
      </Modal>

      {/* Modal: Load Template */}
      <Modal
        open={loadTplOpen}
        onCancel={() => setLoadTplOpen(false)}
        title={lang === 'zh' ? '加载启动模板' : 'Load Launch Template'}
        footer={[
          <Popconfirm
            key="del"
            title={lang === 'zh' ? '删除所选模板？' : 'Delete selected template?'}
            disabled={!selectedTplId}
            onConfirm={async () => {
              if (!selectedTplId) return;
              await api.deleteTemplate(selectedTplId);
              const list = await api.listTemplates();
              setTemplates(list);
              setSelectedTplId(undefined);
              message.success(lang === 'zh' ? '模板已删除' : 'Template deleted');
            }}
          >
            <Button danger disabled={!selectedTplId}>
              {lang === 'zh' ? '删除' : 'Delete'}
            </Button>
          </Popconfirm>,
          <Button
            key="load"
            type="primary"
            disabled={!selectedTplId}
            onClick={() => {
              const found = templates.find((t) => t.id === selectedTplId);
              if (found) applyTemplate(found);
            }}
          >
            {lang === 'zh' ? '加载模板' : 'Load Template'}
          </Button>,
        ]}
      >
        <Select
          style={{ width: '100%' }}
          placeholder={lang === 'zh' ? '请选择模板' : 'Select a template'}
          value={selectedTplId}
          onChange={setSelectedTplId}
          options={templates.map((t) => ({
            value: t.id,
            label: `${t.name} (${t.region} / ${t.instance_type} / ${t.os_id})`,
          }))}
        />
      </Modal>

      {/* Modal: EC2 Connect & Credentials (Password / Key Pair / Reset Password) */}
      <Modal
        open={Boolean(connectInstance)}
        onCancel={() => {
          setConnectInstance(null);
          setConnectCred(null);
        }}
        footer={null}
        width={isMobile ? 'calc(100vw - 16px)' : 720}
        title={
          connectInstance
            ? lang === 'zh'
              ? `EC2 连接信息与凭据 (${connectInstance.name ? `${connectInstance.name} · ` : ''}${connectInstance.instance_id})`
              : `EC2 Connection & Credentials (${connectInstance.instance_id})`
            : ''
        }
      >
        {connectInstance && (
          <ProCard ghost loading={connectCredLoading}>
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
              <ProDescriptions
                column={{ xs: 1, sm: 2 }}
                bordered
                size="small"
                dataSource={connectInstance}
                columns={[
                  {
                    title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4',
                    dataIndex: 'public_ip',
                    render: (_, r) =>
                      r.public_ip ? (
                        <Space size={6}>
                          <Typography.Text copyable code>{r.public_ip}</Typography.Text>
                          {r.eip_allocation_id && <Tag color="gold">EIP</Tag>}
                        </Space>
                      ) : (
                        '-'
                      ),
                  },
                  {
                    title: 'IPv6',
                    dataIndex: 'ipv6',
                    render: (_, r) =>
                      r.ipv6 ? <Typography.Text copyable code>{r.ipv6}</Typography.Text> : '-',
                  },
                  { title: lang === 'zh' ? '区域' : 'Region', render: () => listRegion },
                  { title: lang === 'zh' ? '平台' : 'Platform', dataIndex: 'platform' },
                  {
                    title: lang === 'zh' ? '密钥对' : 'Key Pair',
                    dataIndex: 'key_name',
                    render: (_, r) => r.key_name || '-',
                  },
                  { title: lang === 'zh' ? '状态' : 'State', dataIndex: 'state' },
                ]}
              />

              {/* Saved Password Card (Linked with Launch & Reset Password) */}
              <ProCard
                bordered
                size="small"
                title={
                  <Space size={8}>
                    <LockOutlined style={{ color: connectCred?.saved_password ? '#52c41a' : undefined }} />
                    <span>
                      {lang === 'zh' ? '登录密码（面板加密托管）' : 'Login Password (Encrypted in Panel)'}
                    </span>
                  </Space>
                }
                extra={
                  <Space size={8}>
                    {connectCred?.saved_password && (
                      <Button
                        type="primary"
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(connectCred.saved_password || '');
                            message.success(lang === 'zh' ? '密码已复制到剪贴板' : 'Password copied');
                          } catch {
                            message.warning(lang === 'zh' ? '请展开密码后手动复制' : 'Please reveal and copy manually');
                          }
                        }}
                      >
                        {lang === 'zh' ? '复制密码' : 'Copy'}
                      </Button>
                    )}
                    <Button
                      size="small"
                      icon={<ReloadOutlined />}
                      onClick={() => openResetPasswordModal(connectInstance)}
                    >
                      {connectCred?.saved_password
                        ? lang === 'zh'
                          ? '重置密码'
                          : 'Reset Password'
                        : lang === 'zh'
                          ? '设置 / 重置密码'
                          : 'Set / Reset Password'}
                    </Button>
                  </Space>
                }
              >
                {connectCred?.saved_password ? (
                  <Space direction="vertical" size={10} style={{ width: '100%' }}>
                    <Row gutter={[12, 12]} align="middle">
                      <Col xs={24} sm={8}>
                        <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>
                          {lang === 'zh' ? '登录用户名' : 'Username'}
                        </Typography.Text>
                        <Typography.Text copyable code>
                          {connectCred.saved_username ||
                            (connectInstance.platform?.toLowerCase().includes('win') ? 'Administrator' : 'root')}
                        </Typography.Text>
                      </Col>
                      <Col xs={24} sm={16}>
                        <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>
                          {lang === 'zh' ? '登录密码（点右侧眼睛可明文查看）' : 'Password'}
                        </Typography.Text>
                        <Input.Password readOnly value={connectCred.saved_password} />
                      </Col>
                    </Row>
                    {connectInstance.public_ip && (
                      <div>
                        <Typography.Text type="secondary" style={{ marginRight: 8 }}>
                          {connectInstance.platform?.toLowerCase().includes('win') ? 'RDP:' : 'SSH:'}
                        </Typography.Text>
                        <Typography.Text copyable code>
                          {connectInstance.platform?.toLowerCase().includes('win')
                            ? `${connectInstance.public_ip}:3389`
                            : `ssh ${connectCred.saved_username || 'root'}@${connectInstance.public_ip}`}
                        </Typography.Text>
                      </div>
                    )}
                  </Space>
                ) : (
                  <Typography.Text type="secondary">
                    {lang === 'zh'
                      ? '面板暂未托管该实例的登录密码。可点击右上角「设置 / 重置密码」远程改密并自动加密保存。'
                      : 'No saved password in panel yet. Click "Set / Reset Password" above to reset and vault it.'}
                  </Typography.Text>
                )}
              </ProCard>

              {/* Key Pair / Managed PEM Private Key Card */}
              {(connectCred?.managed_key || connectInstance.key_name) && (
                <ProCard
                  bordered
                  size="small"
                  title={
                    <Space size={8}>
                      <KeyOutlined style={{ color: '#1677ff' }} />
                      <span>
                        {lang === 'zh'
                          ? `SSH 密钥对 (${connectInstance.key_name || connectCred?.managed_key?.key_name})`
                          : `SSH Key Pair (${connectInstance.key_name || connectCred?.managed_key?.key_name})`}
                      </span>
                    </Space>
                  }
                  extra={
                    connectCred?.managed_key && (
                      <Space size={8}>
                        <Button
                          size="small"
                          type={connectCred.saved_password ? 'default' : 'primary'}
                          icon={<DownloadOutlined />}
                          onClick={async () => {
                            if (!connectCred.managed_key) return;
                            try {
                              const res = await api.downloadManagedKey(connectCred.managed_key.id);
                              const blob = new Blob([res.key_material], { type: 'application/x-pem-file' });
                              const url = URL.createObjectURL(blob);
                              const a = document.createElement('a');
                              a.href = url;
                              a.download = `${res.key_name}.pem`;
                              a.click();
                              URL.revokeObjectURL(url);
                              message.success(
                                lang === 'zh' ? `已下载 ${res.key_name}.pem` : `Downloaded ${res.key_name}.pem`
                              );
                            } catch (e: any) {
                              message.error(e.message);
                            }
                          }}
                        >
                          {lang === 'zh' ? '下载 .pem 私钥' : 'Download .pem'}
                        </Button>
                        <Popconfirm
                          title={
                            lang === 'zh'
                              ? '仅从面板删除本地托管私钥（不影响 AWS 上的密钥对），确认？'
                              : 'Remove managed key from panel?'
                          }
                          onConfirm={async () => {
                            if (!connectCred.managed_key) return;
                            try {
                              await api.deleteManagedKey(connectCred.managed_key.id);
                              message.success(lang === 'zh' ? '已删除本地托管私钥' : 'Managed key removed');
                              setConnectCred((prev) => (prev ? { ...prev, managed_key: null } : prev));
                            } catch (e: any) {
                              message.error(e.message);
                            }
                          }}
                        >
                          <Button size="small" danger icon={<DeleteOutlined />} />
                        </Popconfirm>
                      </Space>
                    )
                  }
                >
                  <Space direction="vertical" size={8} style={{ width: '100%' }}>
                    {connectInstance.public_ip && !connectInstance.platform?.toLowerCase().includes('win') && (
                      <div>
                        <Typography.Text type="secondary" style={{ marginRight: 8 }}>
                          {lang === 'zh' ? '私钥直连命令：' : 'SSH with key:'}
                        </Typography.Text>
                        <Typography.Text copyable code>
                          {`ssh -i ${connectInstance.key_name || connectCred?.managed_key?.key_name}.pem ubuntu@${connectInstance.public_ip}`}
                        </Typography.Text>
                      </div>
                    )}
                    {connectInstance.platform?.toLowerCase().includes('win') && (
                      <Button
                        size="small"
                        icon={<WindowsOutlined />}
                        onClick={async () => {
                          setSelectedKeys([connectInstance.instance_id]);
                          setWinPwdResult(null);
                          setWinPwdOpen(true);
                          try {
                            const res = await api.listManagedKeys(listRegion);
                            setManagedKeys(res.managed_keys || []);
                          } catch {
                            setManagedKeys([]);
                          }
                        }}
                      >
                        {lang === 'zh' ? '使用密钥解密 Windows 初始密码' : 'Decrypt Windows Password'}
                      </Button>
                    )}
                  </Space>
                </ProCard>
              )}
            </Space>
          </ProCard>
        )}
      </Modal>

      {/* ModalForm: Reset EC2 Login Password (Stop -> UserData -> Start + Auto-Sync Vault) */}
      <ModalForm
        open={Boolean(resetPwdTarget)}
        onOpenChange={(open) => {
          if (!open) setResetPwdTarget(null);
        }}
        form={resetPwdForm}
        width={isMobile ? 'calc(100vw - 16px)' : 540}
        title={
          resetPwdTarget
            ? lang === 'zh'
              ? `重置登录密码 (${resetPwdTarget.instance_id})`
              : `Reset Password (${resetPwdTarget.instance_id})`
            : ''
        }
        modalProps={{ destroyOnClose: false, maskClosable: !resetPwdBusy }}
        submitter={{
          searchConfig: {
            submitText: lang === 'zh' ? '确认重置密码' : 'Reset Password',
            resetText: lang === 'zh' ? '取消' : 'Cancel',
          },
          submitButtonProps: {
            type: 'primary',
            loading: resetPwdBusy,
          },
        }}
        onFinish={async (vals: any) => {
          if (!resetPwdTarget) return false;
          setResetPwdBusy(true);
          const hide = message.loading(
            lang === 'zh'
              ? '正在执行关机 → 注入改密脚本 → 重新开机（约需 30–60 秒）...'
              : 'Stopping instance, updating UserData, and restarting (~30–60s)...',
            0
          );
          try {
            const res = await api.resetEc2Password(
              listRegion,
              resetPwdTarget.instance_id,
              vals.new_password,
              resetPwdTarget.platform
            );
            hide();
            message.success(
              lang === 'zh'
                ? `密码已重置并同步保存至「连接」凭据（${res.username}），实例正在开机，约 30–60 秒后可用新密码登录`
                : `Password reset & vaulted (${res.username}). Instance is booting (~30–60s).`,
              6
            );
            if (connectInstance && connectInstance.instance_id === resetPwdTarget.instance_id) {
              setConnectCred((prev) => ({
                ...(prev || {}),
                saved_password: res.saved_password,
                saved_username: res.username,
              }));
            }
            const targetId = resetPwdTarget.instance_id;
            setResetPwdTarget(null);
            await handleCheckInstances(listRegion);
            // If Connect modal is open, refresh its instance reference so updated IP appears
            if (connectInstance && connectInstance.instance_id === targetId) {
              const latest = await api.checkInstances(listRegion, false).catch(() => null);
              const matched = latest?.instances?.find((x) => x.instance_id === targetId);
              if (matched) setConnectInstance(matched);
            }
            return true;
          } catch (e: any) {
            hide();
            message.error(e.message);
            return false;
          } finally {
            setResetPwdBusy(false);
          }
        }}
      >
        {resetPwdTarget && (
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            {resetPwdTarget.eip_allocation_id ? (
              <Alert
                type="success"
                showIcon
                message={
                  lang === 'zh'
                    ? '该实例已绑定弹性 IP (EIP)，重置密码需短暂关机再开机，公网 IPv4 保持不变。'
                    : 'Elastic IP attached — public IPv4 will remain unchanged after Stop/Start.'
                }
              />
            ) : (
              <Alert
                type="warning"
                showIcon
                message={
                  lang === 'zh'
                    ? '注意：该实例未绑定弹性 IP (EIP)，重置密码需短暂关机再开机，开机后动态公网 IPv4 将会变动（IPv6 与内网 IP 不变）。'
                    : 'Warning: No Elastic IP attached — dynamic public IPv4 will change after Stop/Start.'
                }
              />
            )}
            <ProFormText
              name="new_password"
              label={
                resetPwdTarget.platform?.toLowerCase().includes('win')
                  ? lang === 'zh'
                    ? '新登录密码（Administrator）'
                    : 'New Password (Administrator)'
                  : lang === 'zh'
                    ? '新登录密码（root，同时自动确保开启 SSH 密码登录）'
                    : 'New Password (root)'
              }
              rules={[{ required: true }]}
              fieldProps={{
                addonAfter: (
                  <Tooltip title={lang === 'zh' ? '生成强随机密码' : 'Generate random password'}>
                    <Button
                      type="text"
                      size="small"
                      icon={<ReloadOutlined />}
                      onClick={() => resetPwdForm.setFieldValue('new_password', generatePassword(16))}
                    />
                  </Tooltip>
                ),
              }}
            />
          </Space>
        )}
      </ModalForm>

      {/* Drawer: Instance Details */}
      <Drawer
        open={Boolean(detailInstance)}
        onClose={() => setDetailInstance(null)}
        width={isMobile ? '100%' : 620}
        title={detailInstance ? `${detailInstance.instance_id}` : ''}
      >
        {detailInstance && (
          <ProDescriptions
            column={1}
            bordered
            dataSource={detailInstance}
            columns={[
              { title: 'Instance ID', dataIndex: 'instance_id', copyable: true },
              { title: lang === 'zh' ? '名称' : 'Name', dataIndex: 'name' },
              { title: lang === 'zh' ? '状态' : 'State', dataIndex: 'state' },
              { title: lang === 'zh' ? '机型' : 'Instance Type', dataIndex: 'instance_type' },
              {
                title: lang === 'zh' ? '磁盘大小' : 'Disk Size',
                render: (_, r) => {
                  const vols = r.volumes || [];
                  if (vols.length === 0) {
                    return r.total_disk_gb ? `${r.total_disk_gb} GB` : '-';
                  }
                  return (
                    <Space direction="vertical" size={4}>
                      <Typography.Text strong>
                        {lang === 'zh' ? `总计 ${r.total_disk_gb ?? vols.reduce((s, v) => s + v.size_gb, 0)} GB` : `Total ${r.total_disk_gb ?? vols.reduce((s, v) => s + v.size_gb, 0)} GB`}
                      </Typography.Text>
                      <Space wrap size={6}>
                        {vols.map((v) => (
                          <Tag key={v.volume_id} color="blue" style={{ margin: 0 }}>
                            {v.device_name} · {v.size_gb} GB{v.volume_type ? ` (${v.volume_type})` : ''}
                          </Tag>
                        ))}
                      </Space>
                    </Space>
                  );
                },
              },
              { title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4', dataIndex: 'public_ip', copyable: true },
              { title: lang === 'zh' ? '内网 IPv4' : 'Private IPv4', dataIndex: 'private_ip', copyable: true },
              { title: 'IPv6', dataIndex: 'ipv6', copyable: true },
              { title: 'EIP Allocation ID', dataIndex: 'eip_allocation_id' },
              { title: lang === 'zh' ? '可用区' : 'Availability Zone', dataIndex: 'availability_zone' },
              { title: 'VPC ID', dataIndex: 'vpc_id', copyable: true },
              { title: 'Subnet ID', dataIndex: 'subnet_id', copyable: true },
              { title: 'ENI ID', dataIndex: 'network_interface_id', copyable: true },
              { title: lang === 'zh' ? '密钥对' : 'Key Name', dataIndex: 'key_name' },
              { title: lang === 'zh' ? '平台' : 'Platform', dataIndex: 'platform' },
              { title: lang === 'zh' ? '启动时间' : 'Launch Time', dataIndex: 'launch_time' },
            ]}
          />
        )}
      </Drawer>

      {/* Modal: Export */}
      <Modal
        open={exportOpen}
        onCancel={() => setExportOpen(false)}
        footer={null}
        width={isMobile ? 'calc(100vw - 16px)' : 700}
        title={lang === 'zh' ? `导出所选实例 (${selectedInstances.length})` : `Export Selected (${selectedInstances.length})`}
      >
        <Tabs
          items={[
            {
              key: 'txt',
              label: 'TSV / Text',
              children: (
                <Typography.Paragraph copyable={{ text: exportText }}>
                  <pre style={{ margin: 0, overflow: 'auto', maxHeight: 320 }}>{exportText}</pre>
                </Typography.Paragraph>
              ),
            },
            {
              key: 'json',
              label: 'JSON',
              children: (
                <Typography.Paragraph copyable={{ text: JSON.stringify(selectedInstances, null, 2) }}>
                  <pre style={{ margin: 0, overflow: 'auto', maxHeight: 320 }}>
                    {JSON.stringify(selectedInstances, null, 2)}
                  </pre>
                </Typography.Paragraph>
              ),
            },
          ]}
        />
      </Modal>

      {/* ModalForm: Change Name */}
      <ModalForm
        open={renameOpen}
        onOpenChange={setRenameOpen}
        title={lang === 'zh' ? '修改实例名称' : 'Change Instance Name'}
        modalProps={{ destroyOnClose: true }}
        onFinish={async (vals: any) => {
          try {
            await api.renameInstances(
              listRegion,
              selectedInstances.map((i) => i.instance_id),
              vals.name
            );
            message.success(lang === 'zh' ? '名称已更新' : 'Name updated');
            await handleCheckInstances(listRegion);
            return true;
          } catch (e: any) {
            message.error(e.message);
            return false;
          }
        }}
      >
        <ProFormText
          name="name"
          label={lang === 'zh' ? '新名称 (Tag: Name)' : 'New Name'}
          initialValue={firstSelected?.name || ''}
          rules={[{ required: true }]}
        />
      </ModalForm>

      {/* ModalForm: Get Windows Password */}
      <ModalForm
        open={winPwdOpen}
        onOpenChange={setWinPwdOpen}
        title={lang === 'zh' ? `获取 Windows 密码 (${firstSelected?.instance_id})` : `Get Windows Password (${firstSelected?.instance_id})`}
        modalProps={{ destroyOnClose: true }}
        onFinish={async (vals: any) => {
          if (!firstSelected) return false;
          try {
            const res = await api.getWindowsPassword(
              listRegion,
              firstSelected.instance_id,
              vals.private_key_pem || '',
              vals.managed_key_id || null
            );
            if (!res.ready) {
              message.warning(res.message || 'Password not ready');
              return false;
            }
            if (res.decrypted_password) {
              setWinPwdResult(res.decrypted_password);
              message.success(lang === 'zh' ? '密码解密成功' : 'Password decrypted');
            } else {
              setWinPwdResult(res.encrypted_data);
              message.info(lang === 'zh' ? '已获取密文（选择托管密钥或填入 PEM 私钥可自动解密）' : 'Fetched ciphertext');
            }
            return false;
          } catch (e: any) {
            message.error(e.message);
            return false;
          }
        }}
      >
        {managedKeys.length > 0 && (
          <ProFormSelect
            name="managed_key_id"
            label={lang === 'zh' ? '使用面板加密托管的私钥（免手动粘贴）' : 'Use Panel-Managed Private Key'}
            placeholder={lang === 'zh' ? '选择托管密钥（可选）' : 'Select managed key (optional)'}
            options={managedKeys.map((k) => ({
              value: k.id,
              label: `${k.key_name} (${k.region} · ${k.key_pair_id})`,
            }))}
          />
        )}
        <ProFormTextArea
          name="private_key_pem"
          label={lang === 'zh' ? '或手动粘贴 PEM 私钥内容（自动本地 RSA 解密）' : 'Or Paste PEM Private Key'}
          placeholder="-----BEGIN RSA PRIVATE KEY-----"
          fieldProps={{ rows: 5 }}
        />
        {winPwdResult && (
          <Alert
            type="success"
            message={lang === 'zh' ? '解密结果 / 密码数据' : 'Result'}
            description={<Typography.Text copyable code>{winPwdResult}</Typography.Text>}
          />
        )}
      </ModalForm>

      {/* ModalForm: Reinstall OS */}
      <ModalForm
        open={reinstallOpen}
        onOpenChange={setReinstallOpen}
        title={lang === 'zh' ? `重装系统 (${firstSelected?.instance_id})` : `Reinstall OS (${firstSelected?.instance_id})`}
        modalProps={{ destroyOnClose: true }}
        initialValues={{ os_id: 'ubuntu-24.04', arch: 'x86_64' }}
        onFinish={async (vals: any) => {
          if (!firstSelected) return false;
          try {
            const res = await api.reinstallInstance(listRegion, firstSelected.instance_id, vals.os_id, vals.arch);
            message.success(
              lang === 'zh'
                ? `重装任务已提交 (${res.task_id})，新镜像：${res.ami_id}`
                : `Replace root volume task started: ${res.task_id}`
            );
            return true;
          } catch (e: any) {
            message.error(e.message);
            return false;
          }
        }}
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message={
            lang === 'zh'
              ? '使用 AWS ReplaceRootVolumeTask 原地替换根卷，保留实例 ID 和 IP，原根卷数据将被清空。'
              : 'Uses AWS ReplaceRootVolumeTask in-place. Preserves Instance ID & IP; wipes root volume data.'
          }
        />
        <ProFormSelect name="os_id" label={lang === 'zh' ? '目标系统' : 'Target OS'} options={allOsOptions} rules={[{ required: true }]} />
        <ProFormRadio.Group
          name="arch"
          label={lang === 'zh' ? '架构' : 'Architecture'}
          options={[
            { label: 'x86_64 (AMD/Intel)', value: 'x86_64' },
            { label: 'arm64 (Graviton)', value: 'arm64' },
          ]}
        />
      </ModalForm>

      {/* ModalForm: Edit UserData */}
      <ModalForm
        open={userDataOpen}
        onOpenChange={setUserDataOpen}
        title={lang === 'zh' ? `编辑 UserData (${firstSelected?.instance_id})` : `Edit UserData (${firstSelected?.instance_id})`}
        modalProps={{ destroyOnClose: true }}
        initialValues={{ userdata: userDataInitial }}
        onFinish={async (vals: any) => {
          if (!firstSelected) return false;
          try {
            const res = await api.setUserData(listRegion, firstSelected.instance_id, vals.userdata || '');
            message.success(res.note);
            return true;
          } catch (e: any) {
            message.error(e.message);
            return false;
          }
        }}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={
            lang === 'zh'
              ? '注意：AWS 要求 EC2 实例必须先「关机 (stopped)」才能修改 UserData。'
              : 'Note: AWS requires the EC2 instance to be stopped before modifying UserData.'
          }
        />
        <ProFormTextArea name="userdata" label="UserData" fieldProps={{ rows: 8 }} />
      </ModalForm>

      {/* Modal: Manage Multiple IPs */}
      <Modal
        open={manageIpsOpen}
        onCancel={() => setManageIpsOpen(false)}
        footer={null}
        width={isMobile ? 'calc(100vw - 16px)' : 780}
        title={lang === 'zh' ? `管理多 IP (${firstSelected?.instance_id})` : `Manage IPs (${firstSelected?.instance_id})`}
      >
        {eniInterfaces.map((eni) => (
          <ProCard
            key={eni.network_interface_id}
            title={`ENI: ${eni.network_interface_id}`}
            bordered
            style={{ marginBottom: 12 }}
            extra={
              <Button
                size="small"
                type="primary"
                icon={<PlusOutlined />}
                loading={manageIpsLoading}
                onClick={async () => {
                  if (!firstSelected) return;
                  try {
                    await api.manageIps({
                      region: listRegion,
                      instance_id: firstSelected.instance_id,
                      op: 'assign_secondary',
                      network_interface_id: eni.network_interface_id,
                    });
                    message.success(lang === 'zh' ? '已新增辅助内网 IP' : 'Secondary private IP assigned');
                    await loadEniIps(firstSelected.instance_id);
                  } catch (e: any) {
                    message.error(e.message);
                  }
                }}
              >
                {lang === 'zh' ? '新增内网 IP' : 'Add Private IP'}
              </Button>
            }
          >
            <ProTable
              rowKey="private_ip"
              size="small"
              search={false}
              options={false}
              pagination={false}
              loading={manageIpsLoading}
              dataSource={eni.ips || []}
              columns={[
                {
                  title: lang === 'zh' ? '内网 IP' : 'Private IP',
                  dataIndex: 'private_ip',
                  render: (_, r: any) => (
                    <Space>
                      <Typography.Text code>{r.private_ip}</Typography.Text>
                      {r.primary && <Tag color="blue">{lang === 'zh' ? '主IP' : 'Primary'}</Tag>}
                    </Space>
                  ),
                },
                {
                  title: lang === 'zh' ? '公网 IP' : 'Public IP',
                  dataIndex: 'public_ip',
                  render: (_, r: any) =>
                    r.public_ip ? <Typography.Text copyable code>{r.public_ip}</Typography.Text> : '-',
                },
                { title: 'Allocation ID', dataIndex: 'allocation_id', render: (_, r: any) => r.allocation_id || '-' },
                {
                  title: lang === 'zh' ? '操作' : 'Action',
                  valueType: 'option',
                  render: (_, r: any) => [
                    !r.allocation_id && (
                      <Button
                        key="bind"
                        size="small"
                        onClick={async () => {
                          if (!firstSelected) return;
                          try {
                            await api.manageIps({
                              region: listRegion,
                              instance_id: firstSelected.instance_id,
                              op: 'bind_eip',
                              network_interface_id: eni.network_interface_id,
                              private_ip: r.private_ip,
                            });
                            message.success(lang === 'zh' ? '已分配并绑定 EIP' : 'EIP bound');
                            await loadEniIps(firstSelected.instance_id);
                            await handleCheckInstances(listRegion);
                          } catch (e: any) {
                            message.error(e.message);
                          }
                        }}
                      >
                        {lang === 'zh' ? '绑定新 EIP' : 'Bind EIP'}
                      </Button>
                    ),
                    r.allocation_id && (
                      <Popconfirm
                        key="rel"
                        title={lang === 'zh' ? '解绑并释放该 EIP？' : 'Release this EIP?'}
                        onConfirm={async () => {
                          if (!firstSelected) return;
                          try {
                            await api.manageIps({
                              region: listRegion,
                              instance_id: firstSelected.instance_id,
                              op: 'release_eip',
                              allocation_id: r.allocation_id,
                              association_id: r.association_id,
                            });
                            message.success(lang === 'zh' ? 'EIP 已释放' : 'EIP released');
                            await loadEniIps(firstSelected.instance_id);
                            await handleCheckInstances(listRegion);
                          } catch (e: any) {
                            message.error(e.message);
                          }
                        }}
                      >
                        <Button size="small" danger>
                          {lang === 'zh' ? '释放 EIP' : 'Release EIP'}
                        </Button>
                      </Popconfirm>
                    ),
                    !r.primary && (
                      <Popconfirm
                        key="unassign"
                        title={lang === 'zh' ? '移除该辅助内网 IP？' : 'Unassign secondary IP?'}
                        onConfirm={async () => {
                          if (!firstSelected) return;
                          try {
                            await api.manageIps({
                              region: listRegion,
                              instance_id: firstSelected.instance_id,
                              op: 'unassign_secondary',
                              network_interface_id: eni.network_interface_id,
                              private_ip: r.private_ip,
                            });
                            message.success(lang === 'zh' ? '已移除内网 IP' : 'Unassigned');
                            await loadEniIps(firstSelected.instance_id);
                          } catch (e: any) {
                            message.error(e.message);
                          }
                        }}
                      >
                        <Button size="small" danger icon={<DeleteOutlined />} />
                      </Popconfirm>
                    ),
                  ],
                },
              ]}
            />
          </ProCard>
        ))}
      </Modal>

      {/* ModalForm: Create Global Accelerator (AGA) */}
      <ModalForm
        open={agaOpen}
        onOpenChange={setAgaOpen}
        title={lang === 'zh' ? `创建 Global Accelerator (${firstSelected?.instance_id})` : `Create AGA (${firstSelected?.instance_id})`}
        modalProps={{ destroyOnClose: true }}
        initialValues={{
          name: firstSelected ? `aga-${firstSelected.instance_id}` : '',
          from_port: 1,
          to_port: 65535,
          protocol: 'TCP',
        }}
        onFinish={async (vals: any) => {
          if (!firstSelected) return false;
          try {
            const res = await api.createAga({ region: listRegion, instance_id: firstSelected.instance_id, ...vals });
            setAgaResult(res.accelerator);
            message.success(lang === 'zh' ? 'Global Accelerator 创建成功' : 'AGA created');
            return false;
          } catch (e: any) {
            message.error(e.message);
            return false;
          }
        }}
      >
        <ProFormText name="name" label={lang === 'zh' ? '加速器名称' : 'Accelerator Name'} rules={[{ required: true }]} />
        <ProForm.Group>
          <ProFormDigit name="from_port" label={lang === 'zh' ? '起始端口' : 'From Port'} min={1} max={65535} />
          <ProFormDigit name="to_port" label={lang === 'zh' ? '结束端口' : 'To Port'} min={1} max={65535} />
          <ProFormSelect
            name="protocol"
            label={lang === 'zh' ? '协议' : 'Protocol'}
            options={[
              { label: 'TCP', value: 'TCP' },
              { label: 'UDP', value: 'UDP' },
            ]}
          />
        </ProForm.Group>
        {agaResult && (
          <Alert
            type="success"
            message="Global Accelerator Ready"
            description={
              <Space direction="vertical">
                <Typography.Text copyable>DNS: {agaResult.DnsName}</Typography.Text>
                <Typography.Text copyable>
                  IPs: {(agaResult.IpSets || []).flatMap((s: any) => s.IpAddresses || []).join(', ')}
                </Typography.Text>
              </Space>
            }
          />
        )}
      </ModalForm>
    </>
  );
};
