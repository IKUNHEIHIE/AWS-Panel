import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ApiOutlined,
  CloudUploadOutlined,
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DownloadOutlined,
  EditOutlined,
  FolderOpenOutlined,
  GlobalOutlined,
  KeyOutlined,
  LockOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  SettingOutlined,
  SwapOutlined,
  SyncOutlined,
  ThunderboltOutlined,
  UserOutlined,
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
} from '@ant-design/pro-components';
import { InstanceList } from './instances/InstanceList';
import {
  Alert,
  App,
  Button,
  Col,
  Collapse,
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
import { useAwsApi } from '../AwsScope';
import { ApiError, ec2Inventory, formatBytes, formatDuration } from '../api';
import {
  definitelyRejected, launchScope, newLaunchRef, pendingLaunch, subscribeLaunch, updateLaunch,
  type LaunchRef,
} from './ec2/launchReview';
import {
  ActionMenu,
  Addresses,
  InstanceStatus,
  InstanceToolbar,
  LastQuery,
  RowActions,
  LaunchFooter,
  sizes as panelWidths,
} from './instances/InstanceUI';
import { useInventory, QueryError } from './instances/useInventory';
import { launchProgress, type LaunchPause } from './ec2/launchProgress';
import { Ec2PowerDialog } from './ec2/Ec2PowerDialog';
import { powerLabels, powerRequest, type PowerAction, type PowerRequest } from './ec2/actions';
import { Ec2DetailDrawer } from './ec2/Ec2DetailDrawer';
import { Ec2FirewallModal } from './ec2/Ec2FirewallModal';
import { Ec2MultiIpModal } from './ec2/Ec2MultiIpModal';
import { Ec2QuotaRegionsTab } from './ec2/Ec2QuotaRegionsTab';
import { cachedQuotas, quotaSchema } from './ec2/quotaCacheVersion';
import { Ec2ScanTab, type Ec2ScanData } from './ec2/Ec2ScanTab';
import {
  DEFAULT_EBS_RATES,
  effectiveMonthlyUsdNum,
  estimateMonthlyUsd,
  formatUsdMonthly,
  generatePassword,
  launchEstimate,
  launchSizes,
  groupCategory,
  type EbsPriceRates,
  type OnDemandPriceEntry,
  type SpotPriceEntry,
} from './ec2/pricing';
import {
  useGroupedFavoriteSelectProps,
  useRegionFavorites,
  useRegionSelectProps,
} from '../regionFavorites';
import { readSession, writeSession } from '../storage';
import type {
  AccountSummary,
  Ec2Instance,
  InstanceTypeInfo,
  LaunchTemplate,
  ManagedKeyPairSummary,
  OsInfo,
  ProbeResult,
  QuotaItem,
  RegionInfo,
  RegionStatusesResponse,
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
  activeTab: 'instances' | 'quota' | 'scan';
  quotaRegion: string;
  quotas: QuotaItem[];
  quotaSchema?: number;
  regionStatuses?: RegionStatusesResponse | null;
  launchMode: 'general' | 'http' | 'socks5';
  authType: 'password' | 'key_pair';
  launchRegion: string;
  listRegion: string;
  formDraft?: Record<string, any>;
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
  const api = useAwsApi();
  const { message, modal } = App.useApp();
  const zh = lang === 'zh';
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const initRegion = defaultRegion || 'ap-southeast-1';
  const cacheKey = `awspanel_ec2_${accountKey}`;
  // AwsScope remounts this page when the account changes. Read the draft
  // once, then let the form own it while the drawer is mounted.
  const [cached] = useState(() => readSession<Ec2SessionCache>(cacheKey, {
    activeTab: 'instances',
    quotaRegion: initRegion,
    quotas: [],
    launchMode: 'general',
    authType: 'password',
    launchRegion: initRegion,
    listRegion: initRegion,
  }));

  // Page Tab state
  const normalizeTab = (t?: string): 'instances' | 'quota' | 'scan' =>
    t === 'quota' || t === 'scan' ? t : 'instances';
  const [activeTab, setActiveTabState] = useState<'instances' | 'quota' | 'scan'>(
    normalizeTab(cached.activeTab)
  );
  const setActiveTab = (t: 'instances' | 'quota' | 'scan') => {
    setActiveTabState(t);
    writeSession<Ec2SessionCache>(cacheKey, { activeTab: t });
  };

  // Quota state
  const [quotaRegion, setQuotaRegionState] = useState(cached.quotaRegion);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const quotaRequest = useRef(0);
  const [quotas, setQuotas] = useState<QuotaItem[]>(
    cachedQuotas(cached.quotas, cached.quotaSchema).rows
  );
  const [quotaOutdated, setQuotaOutdated] = useState(
    cachedQuotas(cached.quotas, cached.quotaSchema).outdated
  );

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
  const [onDemandCache, setOnDemandCache] = useState<
    Record<string, { prices: Record<string, OnDemandPriceEntry>; ebs: EbsPriceRates }>
  >({});
  const [onDemandLoading, setOnDemandLoading] = useState(false);
  const [spotPricesMap, setSpotPricesMap] = useState<Record<string, SpotPriceEntry>>({});
  const [spotPricesKey, setSpotPricesKey] = useState<string>('');
  const spotFetchedAt = useRef(0);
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
  const [templates, setTemplates] = useState<LaunchTemplate[]>();
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  const [loadTplOpen, setLoadTplOpen] = useState(false);
  const [selectedTplId, setSelectedTplId] = useState<string | undefined>();

  // Check Instances state
  const [listRegion, setListRegionState] = useState(cached.listRegion);
  const [hideTerminated, setHideTerminated] = useState(true);
  const [power, setPower] = useState<PowerRequest>();
  const [activeInstance, setActiveInstance] = useState<Ec2Instance>();
  const [renameTargets, setRenameTargets] = useState<Ec2Instance[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);

  const setQuotaRegion = (r: string) => {
    if (r !== quotaRegion) {
      quotaRequest.current++;
      setQuotaLoading(false);
      setQuotas([]);
      setQuotaOutdated(false);
      writeSession<Ec2SessionCache>(cacheKey, { quotaRegion: r, quotas: [], quotaSchema });
    }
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
    setSelectedKeys([]);
    setActiveInstance(undefined);
    setIpInstance(undefined);
    setPower(undefined);
    credentialRequest.current++;
    setConnectInstance(null);
    setConnectCred(null);
    setListRegionState(r);
    writeSession<Ec2SessionCache>(cacheKey, { listRegion: r });
  };

  useEffect(() => {
    quotaRequest.current++;
    setQuotaLoading(false);
    const next = cached;
    setActiveTabState(normalizeTab(next.activeTab));
    setQuotaRegionState(next.quotaRegion);
    const savedQuotas = cachedQuotas(next.quotas, next.quotaSchema);
    setQuotas(savedQuotas.rows);
    setQuotaOutdated(savedQuotas.outdated);
    setRegionStatuses(next.regionStatuses ?? null);
    setLaunchModeState(next.launchMode);
    setAuthTypeState(next.authType);
    setLaunchRegionState(next.launchRegion);
    setListRegionState(next.listRegion);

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
    key_username?: string | null;
    login_username?: string | null;
    ami_name?: string | null;
  } | null>(null);
  const [resetPwdTarget, setResetPwdTarget] = useState<Ec2Instance | null>(null);
  const [resetPwdBusy, setResetPwdBusy] = useState(false);
  const [resetPwdForm] = ProForm.useForm();

  const credentialRequest = useRef(0);
  useEffect(() => () => { credentialRequest.current++; }, []);
  const openConnectModal = async (inst: Ec2Instance) => {
    const revision = ++credentialRequest.current;
    setConnectInstance(inst);
    setConnectCred(null);
    setConnectCredLoading(true);
    try {
      const res = await api.getEc2Credential(listRegion, inst.instance_id, inst.key_name || undefined);
      if (revision === credentialRequest.current) setConnectCred(res);
    } catch {
      if (revision === credentialRequest.current) setConnectCred(null);
    } finally {
      if (revision === credentialRequest.current) setConnectCredLoading(false);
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
  const [ipInstance, setIpInstance] = useState<Ec2Instance>();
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
    pause?: LaunchPause;
    trackedInstances: Ec2Instance[];
    probeResults: Record<string, ProbeResult>;
    probingId?: string | null;
  } | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  // Multi-Region Scan state
  const [scanLoading, setScanLoading] = useState(false);
  const [scanData, setScanData] = useState<Ec2ScanData | null>(null);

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

  const openTemplates = async () => {
    setLoadTplOpen(true);
    if (templates || loadingTemplates) return;
    setLoadingTemplates(true);
    try {
      setTemplates(await api.listTemplates());
    } catch (e: any) {
      message.error(e.message);
      setLoadTplOpen(false);
    } finally {
      setLoadingTemplates(false);
    }
  };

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
    if (activeTab === 'quota' && !regionStatuses && !regionStatusLoading) {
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
  const minimumDisk = Math.max(8, osList.find(o => o.id === selectedOsId)?.min_disk_gb ?? 8);
  const sizes = launchSizes(advSummary, minimumDisk);
  const selectedOsFamily: 'linux' | 'windows' = useMemo(() => {
    const os = osList.find((o) => o.id === selectedOsId);
    return os?.family === 'windows' ? 'windows' : 'linux';
  }, [osList, selectedOsId]);

  const currentOnDemandKey = `${launchRegion}|${selectedOsFamily}`;
  const activeOnDemandData = onDemandCache[currentOnDemandKey];
  const activeOnDemandPrices = activeOnDemandData?.prices || {};
  const activeEbsRates = activeOnDemandData?.ebs || DEFAULT_EBS_RATES;
  const selectedOnDemandEntry = activeOnDemandPrices[selectedInstanceType];

  useEffect(() => {
    if (!launchDrawerOpen) return;
    if (onDemandCache[currentOnDemandKey]) return;
    let cancelled = false;
    setOnDemandLoading(true);
    api
      .ondemandPrices(launchRegion, selectedOsFamily)
      .then((res) => {
        if (cancelled) return;
        setOnDemandCache((prev) => ({
          ...prev,
          [currentOnDemandKey]: {
            prices: res.prices || {},
            ebs: res.ebs || DEFAULT_EBS_RATES,
          },
        }));
      })
      .catch(() => {
        // Silently fall back to local baseline estimates if public pricing CDN is unreachable
      })
      .finally(() => {
        if (!cancelled) setOnDemandLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [launchDrawerOpen, launchRegion, selectedOsFamily, currentOnDemandKey]);

  const currentSpotKey = `${accountKey}|${launchRegion}|${selectedOsFamily}`;
  const activeSpotPrices = spotPricesKey === currentSpotKey ? spotPricesMap : {};
  const selectedSpotEntry = advSummary.spot ? activeSpotPrices[selectedInstanceType] : undefined;

  useEffect(() => {
    if (!launchDrawerOpen || !advSummary.spot) return;
    if (spotPricesKey === currentSpotKey && Object.keys(spotPricesMap).length > 0 &&
      Date.now() - spotFetchedAt.current < 600000) {
      setSpotPricesLoading(false);
      return;
    }
    setSpotPricesKey('');
    let cancelled = false;
    setSpotPricesLoading(true);
    api
      .spotPrices(launchRegion, selectedOsFamily)
      .then((res) => {
        if (cancelled) return;
        spotFetchedAt.current = Date.parse(res.fetched_at) || Date.now();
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
      const pa = effectiveMonthlyUsdNum(
        a,
        advSummary.spot,
        activeSpotPrices[a.instance_type],
        activeOnDemandPrices[a.instance_type]
      );
      const pb = effectiveMonthlyUsdNum(
        b,
        advSummary.spot,
        activeSpotPrices[b.instance_type],
        activeOnDemandPrices[b.instance_type]
      );
      if (pa !== pb) return pa - pb;
      if (a.vcpu !== b.vcpu) return a.vcpu - b.vcpu;
      if (a.memory_gib !== b.memory_gib) return a.memory_gib - b.memory_gib;
      return a.instance_type.localeCompare(b.instance_type);
    };

    const toOption = (it: InstanceTypeInfo) => {
      const priceLabel = estimateMonthlyUsd(
        it,
        advSummary.spot,
        activeSpotPrices[it.instance_type],
        activeOnDemandPrices[it.instance_type]
      );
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
                ? '按官方月费从低到高'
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
  }, [effectiveInstanceTypes, lang, advSummary.spot, activeSpotPrices, activeOnDemandPrices, instanceTypeSort]);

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

  const inventory = ec2Inventory.forRegion(accountKey, listRegion);
  const {
    data: instances = [],
    busy: inventoryBusy,
    error: listError,
    updatedAt,
  } = useInventory(
    inventory,
    !!activeAccount &&
      activeTab === 'instances' &&
      !launching && !launchTracker?.open &&
      (!allowedEc2RegionCodes.length || allowedEc2RegionCodes.includes(listRegion))
  );
  const listLoading = !!activeAccount && inventoryBusy;
  const visibleInstances = useMemo(
    () => (hideTerminated ? instances.filter((i) => i.state !== 'terminated') : instances),
    [instances, hideTerminated]
  );

  const selectedInstances = useMemo(() => {
    if (!selectedKeys.length) return [];
    const ids = new Set(selectedKeys);
    return visibleInstances.filter(i => ids.has(i.instance_id));
  }, [visibleInstances, selectedKeys]);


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
    const request = ++quotaRequest.current;
    setQuotaLoading(true);
    try {
      const res = await api.checkQuota(reg);
      if (request !== quotaRequest.current) return;
      setQuotas(res.quotas);
      setQuotaOutdated(false);
      writeSession<Ec2SessionCache>(cacheKey, {
        quotaRegion: reg,
        quotas: res.quotas,
        quotaSchema,
      });
      message.success(lang === 'zh' ? `${reg} 配额检测完成` : `Quota checked for ${reg}`);
    } catch (e: any) {
      if (request === quotaRequest.current) message.error(e.message);
    } finally {
      if (request === quotaRequest.current) setQuotaLoading(false);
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
    setSelectedKeys([]);
    const list = ec2Inventory.forRegion(accountKey, targetRegion);
    list.invalidate();
    await list.load();
  };

  // Poll launched instances until running + public_ip assigned
  useEffect(() => {
    if (!launchTracker?.open || !launchTracker.polling) {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    let canceled = false;
    let querying = false;
    const started = Date.now();
    const doPoll = async () => {
      if (querying || canceled) return;
      querying = true;
      try {
        const res = await api.checkInstances(launchTracker.region, false, accountKey);
        if (canceled) return;
        const { matched, pause, polling } = launchProgress(
          launchTracker.instanceIds, res.instances || [], Date.now() - started
        );
        setLaunchTracker((prev) => prev?.open
          ? { ...prev, trackedInstances: matched, polling, pause }
          : prev);
      } catch {
        if (!canceled) {
          setLaunchTracker(prev => prev?.open
            ? { ...prev, polling: false, pause: 'interrupted' }
            : prev);
        }
      } finally {
        querying = false;
      }
    };

    doPoll();
    pollTimerRef.current = window.setInterval(doPoll, 3500);
    return () => {
      canceled = true;
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [launchTracker?.open, launchTracker?.polling, launchTracker?.region, cacheKey]);

  const scope = launchScope(accountKey, listRegion);
  const pending = useSyncExternalStore(subscribeLaunch, () => pendingLaunch(scope));
  const [reviewing, setReviewing] = useState(false);
  const [closable, setClosable] = useState<LaunchRef | null>(null);

  const reviewLaunch = async (acknowledge = false) => {
    if (reviewing || !pending || (acknowledge && closable !== pending)) return;
    setReviewing(true);
    setClosable(null);
    try {
      const review = await api.reviewEc2Launch(listRegion, pending.id, acknowledge);
      if (pendingLaunch(scope) !== pending) return;
      if (review.status === 'confirmed' && review.instance_ids?.length) {
        updateLaunch(scope, pending, null);
        message.success((zh ? '已确认创建 ' : 'Confirmed ') + review.instance_ids.join(', '));
        await handleCheckInstances(listRegion);
      } else if (review.status === 'closed' || (acknowledge && review.status === 'missing')) {
        updateLaunch(scope, pending, null);
        message.info(zh ? '已解除创建限制，未改动云端资源' : 'Launch guard cleared. No cloud changes.');
      } else {
        const actual = review.request_id && review.request_id !== pending.id
          ? { ...pending, id: review.request_id } : pending;
        if (actual !== pending) updateLaunch(scope, pending, actual);
        if (review.can_close || (review.status === 'missing' && Date.now() - pending.startedAt >= 180000)) {
          setClosable(actual);
        }
        message.warning(zh ? '暂未查到实例，请稍后再核查，并在 AWS 控制台确认。'
          : 'No instance found yet. Check again later and verify in AWS.');
      }
    } catch (error: any) {
      message.error(error.message);
    } finally {
      setReviewing(false);
    }
  };

  const launchLock = useRef(false);
  const handleLaunch = async (vals: any) => {
    if (launchLock.current) return false;
    const region = vals.region || launchRegion;
    const key = launchScope(accountKey, region);
    const request = newLaunchRef();
    const showReview = () => {
      setLaunchDrawerOpen(false);
      setActiveTab('instances');
      setListRegion(region);
      message.warning(zh ? '创建结果待核查，请勿重复提交。' : 'Launch unconfirmed. Review before retrying.');
    };
    if (!updateLaunch(key, null, request)) {
      showReview();
      return false;
    }
    launchLock.current = true;
    setLaunching(true);
    try {
      const actual = launchSizes({
        disk_gb: Number(vals.disk_gb || 8),
        count: Number(vals.count || 1),
        data_disk_type: vals.data_disk_type || '',
        data_disk_gb: Number(vals.data_disk_gb || 125),
      }, Math.max(8, osList.find(o => o.id === vals.os_id)?.min_disk_gb ?? 8));
      const payload = {
        mode: launchMode,
        region,
        request_id: request.id,
        instance_type: vals.instance_type,
        os_id: vals.os_id,
        auth_type: authType,
        password: vals.password || '',
        key_name: authType === 'key_pair' ? vals.key_name : null,
        proxy_username: vals.proxy_username || '',
        proxy_port: Number(vals.proxy_port || 10808),
        disk_gb: actual.disk_gb,
        count: actual.count,
        userdata: vals.userdata || '',
        instance_name: vals.instance_name || '',
        spot: Boolean(vals.spot),
        ipv6: Boolean(vals.ipv6),
        wavelength: Boolean(vals.wavelength),
        data_disk_type: vals.data_disk_type || null,
        data_disk_gb: vals.data_disk_type ? actual.data_disk_gb : null,
        data_disk_delete_on_termination:
          vals.data_disk_delete_on_termination !== undefined
            ? Boolean(vals.data_disk_delete_on_termination)
            : true,
      };
      const res = await api.launchInstance(payload);
      if (!res?.ok || !res.instance_ids?.length) {
        showReview();
        return false;
      }
      if (res.review_required) {
        message.warning(zh ? '实例已创建，记录未写完。请保留登录信息并核查创建结果。'
          : 'Launched, but saving is incomplete. Keep your credentials and review the launch.', 0);
      } else {
        updateLaunch(key, request, null);
      }
      if (!res.review_required) message.success(
        lang === 'zh'
          ? `启动请求已提交！实例 ID: ${res.instance_ids.join(', ')}`
          : `Launched! IDs: ${res.instance_ids.join(', ')}`
      );
      setLaunchDrawerOpen(false);
      setActiveTab('instances');
      setListRegion(payload.region);
      ec2Inventory.forRegion(accountKey, payload.region).invalidate();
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
      if (e instanceof ApiError && definitelyRejected(e.status)) {
        updateLaunch(key, request, null);
        message.error(e.message);
      } else {
        showReview();
      }
      return false;
    } finally {
      launchLock.current = false;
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

  const powerLock = useRef(false);
  const handlePowerAction = async (targets: Ec2Instance[], releaseEips: boolean) => {
    if (!power || actionBusy || powerLock.current || !targets.length) return;
    powerLock.current = true;
    setActionBusy(true);
    const { action } = power;
    try {
      const res = await api.instanceAction(
        listRegion,
        targets.map((i) => i.instance_id),
        action,
        releaseEips,
        releaseEips
          ? targets.filter((r) => r.eip_allocation_id).map((r) => ({
              instance_id: r.instance_id,
              allocation_id: r.eip_allocation_id!,
              association_id: r.eip_association_id || '',
            }))
          : undefined
      );
      if (!res.ok) {
        const items = [...(res.unconfirmed_instances || []), ...(res.unconfirmed_eips || [])];
        message.warning((zh ? '已提交终止请求。以下实例或弹性 IP 结果待核查，请刷新列表，保留地址可能计费。' :
          'Termination submitted. Check these instances or EIPs. Retained addresses may incur charges. ') + items.join(', '), 10);
        return;
      }
      const released = res.released_eips?.length || 0;
      message.success(
        powerLabels[action][zh ? 0 : 1] +
          (zh ? '已提交' : ' submitted') +
          ' (' +
          targets.length +
          ')' +
          (released ? (zh ? ' · 已释放弹性 IP ' : ' · Released EIPs ') + released : '')
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setPower(undefined);
      await handleCheckInstances(listRegion);
      powerLock.current = false;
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

  const regionInfo = regions.find((r) => r.code === listRegion);
  const regionLabel = regionInfo
    ? [regionInfo.flag, zh ? regionInfo.name_zh : regionInfo.name_en, '(' + listRegion + ')'].join(' ')
    : listRegion;
  const blocked = actionBusy || listLoading || !!listError || !activeAccount;
  function powerItem(action: PowerAction, row?: Ec2Instance) {
    return {
      key: action,
      label: powerLabels[action][zh ? 0 : 1],
      danger: action === 'terminate',
      onClick: () => setPower(powerRequest(action, selectedInstances, row)),
    };
  }
  const computeEstimate = selectedTypeObj
    ? effectiveMonthlyUsdNum(selectedTypeObj, advSummary.spot, selectedSpotEntry, selectedOnDemandEntry)
    : undefined;
  const estimate =
    computeEstimate == null ? undefined : launchEstimate(computeEstimate, activeEbsRates, { ...advSummary, ...sizes });
  const estimatedRate =
    !activeOnDemandData ||
    activeEbsRates.fallback_types?.some(t => t === 'gp3' || t === advSummary.data_disk_type) ||
    !(advSummary.spot ? selectedSpotEntry?.min_monthly : selectedOnDemandEntry?.monthly);
  const batchItems: MenuProps['items'] = [
    powerItem('start'),
    powerItem('stop'),
    powerItem('reboot'),
    { type: 'divider' },
    {
      key: 'rename',
      label: zh ? '修改名称' : 'Rename',
      onClick: () => {
        setRenameTargets(selectedInstances);
        setRenameOpen(true);
      },
    },
    { key: 'export', label: zh ? '导出' : 'Export', onClick: () => setExportOpen(true) },
    { type: 'divider' },
    powerItem('terminate'),
  ];
  const moreActionMenuItems = (target: Ec2Instance): NonNullable<MenuProps['items']> => [
    {
      key: 'reset-password',
      icon: <LockOutlined />,
      label: lang === 'zh' ? '重置密码' : 'Reset Password',
      onClick: () => {
        openResetPasswordModal(target);
      },
    },
    {
      key: 'reinstall',
      danger: true,
      label: lang === 'zh' ? '重装系统' : 'Reinstall',
      onClick: () => setReinstallOpen(true),
    },
    { type: 'divider' },
    ...(target.state === 'running' ? [powerItem('reboot', target), powerItem('stop', target)] : []),
    {
      key: 'rotate-ip',
      icon: <SwapOutlined />,
      label: lang === 'zh' ? '更换公网 IPv4' : 'Change public IPv4',
      onClick: () => {
        const targetId = target.instance_id;
        modal.confirm({
          width: panelWidths.ip,
          title:
            lang === 'zh'
              ? `为 ${targetId} 更换公网 IPv4？（无需关机）`
              : `Rotate public IPv4 for ${targetId}?`,
          content: <div style={{ overflowWrap: 'anywhere' }}>
            {activeAccount?.name} · {listRegion} · {target.public_ip || '—'}
            <div>{zh ? '当前连接会中断。原弹性 IP 如有保留仍可能计费。' :
              'Current connections will drop. A retained Elastic IP may still be billed.'}</div>
          </div>,
          okText: lang === 'zh' ? '确认更换' : 'Rotate',
          cancelText: lang === 'zh' ? '取消' : 'Cancel',
          onOk: async () => {
            setActionBusy(true);
            try {
              const res = await api.rotateIp(listRegion, targetId);
              message.success(`New IP: ${res.new_public_ip}`);
              await handleCheckInstances(listRegion);
            } catch (e: any) {
              modal.warning({
                title: zh ? '请先核对公网 IP 状态' : 'Verify public IPs before retrying',
                content: <div style={{ overflowWrap: 'anywhere' }}>
                  {activeAccount?.name} · {listRegion} · {targetId}<br />{e.message}
                </div>,
              });
            } finally {
              setActionBusy(false);
            }
          },
        });
      },
    },
    {
      key: 'allocate-eip',
      icon: <GlobalOutlined />,
      label: lang === 'zh' ? '分配弹性IP' : 'Allocate EIP',
      onClick: () => {
        const targetId = target.instance_id;
        modal.confirm({
          title:
            lang === 'zh'
              ? `分配一个新的弹性 IP 并绑定到 ${targetId}？`
              : `Allocate and associate a new Elastic IP to ${targetId}?`,
          content: <div style={{ overflowWrap: 'anywhere' }}>
            {activeAccount?.name} · {listRegion} · {target.public_ip || '—'}
            <div>{zh ? '新地址可能计费，并会替换原公网 IPv4。' :
              'This replaces the current public IPv4 and may incur charges.'}</div>
          </div>,
          okText: lang === 'zh' ? '确认分配' : 'Allocate',
          cancelText: lang === 'zh' ? '取消' : 'Cancel',
          onOk: async () => {
            setActionBusy(true);
            try {
              const res = await api.allocateEip(listRegion, targetId);
              message.success(`EIP: ${res.public_ip} (${res.allocation_id})`);
              await handleCheckInstances(listRegion);
            } catch (e: any) {
              modal.warning({
                title: zh ? '请先核对公网 IP 状态' : 'Verify public IPs before retrying',
                content: <div style={{ overflowWrap: 'anywhere' }}>
                  {activeAccount?.name} · {listRegion} · {targetId}<br />{e.message}
                </div>,
              });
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
      onClick: () => setIpInstance(target),
    },
    {
      key: 'create-aga',
      icon: <CloudUploadOutlined />,
      label: lang === 'zh' ? '创建AGA' : 'Create AGA',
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
      onClick: () => {
        setRenameTargets([target]);
        setRenameOpen(true);
      },
    },
    {
      key: 'win-pwd',
      icon: <WindowsOutlined />,
      label: lang === 'zh' ? '获取Windows密码' : 'Windows Password',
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
      onClick: async () => {
        setProtectOpen(true);
        setProtectLoading(true);
        try {
          const res = await api.terminationProtection(listRegion, target.instance_id);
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
      onClick: async () => {
        setActionBusy(true);
        try {
          const res = await api.getUserData(listRegion, target.instance_id);
          setActiveInstance(target);
          setUserDataInitial(res.userdata || '');
          setUserDataOpen(true);
        } catch (e: any) {
          message.error(e.message);
        } finally {
          setActionBusy(false);
        }
      },
    },
    { type: 'divider' },
    powerItem('terminate', target),
  ];

  return (
    <>
      {power && (
        <Ec2PowerDialog
          zh={zh}
          request={power}
          context={(activeAccount?.name || 'EC2') + ' / ' + listRegion}
          busy={actionBusy}
          cancel={() => setPower(undefined)}
          confirm={handlePowerAction}
        />
      )}
      {/* Independent Account Selector Bar for EC2 (shared across Instances / Quota & Regions / Scan / Launch) */}
      <ProCard bordered size="small" style={{ marginBottom: 12 }}>
        <div className="instance-scope">
          <div className="instance-field">
            <Typography.Text strong>
              <UserOutlined style={{ color: '#52c41a' }} /> {zh ? '当前账户' : 'Account'}
            </Typography.Text>
            <AccountSelect
              accounts={accounts}
              value={activeAccount?.id}
              onChange={(id) => onSelectAccount(id)}
              lang={lang}
              onManageAccounts={onManageAccounts}
              style={{ width: 280 }}
            />
          </div>
          {activeAccount && (
            <div className="instance-scope-meta">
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
                  ? (zh ? '账户 ID ' : 'Account ') + activeAccount.account_id
                  : activeAccount.access_key_preview}
                {activeAccount.note ? ` · ${activeAccount.note}` : ''}
              </Typography.Text>
            </div>
          )}
        </div>
      </ProCard>

      <ProCard
        bordered
        tabs={{
          activeKey: activeTab,
          onChange: (k) => setActiveTab(k as 'instances' | 'quota' | 'scan'),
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
                <>
                  {listError && <QueryError error={listError} hasData={!!updatedAt} zh={zh} />}
                  <InstanceToolbar
                    zh={zh}
                    count={listError || !activeAccount ? undefined : visibleInstances.length}
                    info={<LastQuery time={updatedAt} zh={zh} />}
                    extra={
                      <Space size={5}>
                        <Switch
                          aria-label={zh ? '隐藏已终止' : 'Hide terminated'}
                          checked={hideTerminated}
                          onChange={(v) => {
                            setSelectedKeys([]);
                            setHideTerminated(v);
                          }}
                          size="small"
                        />
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {zh ? '隐藏已终止' : 'Hide terminated'}
                        </Typography.Text>
                      </Space>
                    }
                    batch={
                      <ActionMenu
                        zh={zh}
                        count={selectedInstances.length}
                        disabled={blocked}
                        menu={{ items: batchItems }}
                      />
                    }
                    region={
                      <Select
                        {...regionSelectProps}
                        aria-label={zh ? '实例区域' : 'Instance region'}
                        popupMatchSelectWidth={false}
                        dropdownStyle={{ minWidth: 'min(300px, 92vw)', maxWidth: '92vw' }}
                        value={listRegion}
                        disabled={actionBusy}
                        onChange={setListRegion}
                        style={{ width: zh ? 245 : 210 }}
                      />
                    }
                    loading={listLoading}
                    canQuery={!!activeAccount && !actionBusy}
                    refresh={() => handleCheckInstances()}
                    disabled={!activeAccount || launching || actionBusy || !!pending}
                    launch={() => {
                      setLaunchRegion(listRegion);
                      launchForm.setFieldValue('region', listRegion);
                      setLaunchDrawerOpen(true);
                      if (authType === 'key_pair') handleLoadKeyPairs(listRegion);
                    }}
                  />
                  {pending && !launching && (
                    <Alert
                      style={{ marginBottom: 12 }}
                      type="warning"
                      showIcon
                      message={zh ? '创建结果待核查，已暂停在此区域重复创建' : 'Unconfirmed launch. New launches paused in this region.'}
                      description={`${listRegion} · ${pending.id}`}
                      action={
                        <Space wrap>
                          <Button loading={reviewing} onClick={() => reviewLaunch()}>
                            {zh ? '核查创建结果' : 'Review launch'}
                          </Button>
                          {closable === pending && (
                            <Popconfirm
                              title={zh ? '已在 AWS 确认没有创建实例？' : 'Confirmed in AWS that no instance was created?'}
                              description={zh ? '解除限制将清除待核查记录和其中的密码，不会删除云端实例。'
                                : 'Clears the pending record and its password. No instance will be deleted.'}
                              onConfirm={() => reviewLaunch(true)}
                            >
                              <Button danger>{zh ? '已核实，解除限制' : 'Clear after verification'}</Button>
                            </Popconfirm>
                          )}
                        </Space>
                      }
                    />
                  )}
                  <InstanceList
                    zh={zh}
                    rowKey={(vm) => vm.instance_id}
                    name={(vm) => vm.name || vm.instance_id}
                    rows={visibleInstances}
                    loading={listLoading}
                    error={listError}
                    selectedKeys={selectedInstances.map(vm => vm.instance_id)}
                    onSelect={setSelectedKeys}
                    disabled={() => blocked}
                    empty={!activeAccount
                      ? (zh ? '请先选择 AWS 账户' : 'Select an AWS account')
                      : instances.length
                        ? (zh ? '已隐藏所有已终止实例' : 'All terminated instances are hidden')
                        : (zh ? '此区域暂无实例' : 'No instances in this region')}
                    identityTitle={zh ? '名称 / 实例 ID' : 'Name / Instance ID'}
                    identity={(vm) => (
                      <div className="instance-identity">
                        <Typography.Link onClick={() => setDetailInstance(vm)}>
                          {vm.name || vm.instance_id}
                        </Typography.Link>
                        <Typography.Text type="secondary" copyable={{ text: vm.instance_id }}>
                          {vm.name ? vm.instance_id : ''}
                        </Typography.Text>
                      </div>
                    )}
                    status={(vm) => (
                      <div className="instance-state">
                        <InstanceStatus state={vm.state} zh={zh} />
                        <Typography.Text type="secondary" title={zh ? '运行时间' : 'Duration'}>
                          {formatDuration(vm.duration_seconds, lang)}
                        </Typography.Text>
                      </div>
                    )}
                    region={() => regionLabel}
                    spec={(vm) => (
                      <div className="instance-spec">
                        <span>{vm.instance_type}</span>
                        <Typography.Text type="secondary">
                          {vm.platform || '—'}{vm.lifecycle === 'spot' && ' · Spot'}
                        </Typography.Text>
                      </div>
                    )}
                    addresses={(vm) => (
                      <Addresses ips={[vm.public_ip, vm.ipv6].filter(Boolean)} eip={!!vm.eip_allocation_id} />
                    )}
                    traffic={(vm) => (
                      <Tooltip title={'In: ' + formatBytes(vm.traffic_in_bytes) + ' / Out: ' + formatBytes(vm.traffic_out_bytes)}>
                        {formatBytes(vm.traffic_total_bytes)}
                      </Tooltip>
                    )}
                    actions={(vm) => (
                      <RowActions zh={zh} details={() => setDetailInstance(vm)}>
                        <Button size="small" type="link" onClick={() => openConnectModal(vm)}>
                          {zh ? '连接' : 'Connect'}
                        </Button>
                        {!['terminated', 'shutting-down'].includes(vm.state) && (
                          <>
                            {vm.state === 'stopped' && (
                              <Button
                                size="small"
                                disabled={blocked}
                                onClick={() => setPower(powerRequest('start', [], vm))}
                              >
                                {zh ? '启动' : 'Start'}
                              </Button>
                            )}
                            <Button
                              type="link"
                              size="small"
                              disabled={blocked}
                              onClick={() => {
                                setActiveInstance(vm);
                                setFwGroups([]);
                                setFwOpen(true);
                                void loadFirewall(vm.instance_id);
                              }}
                            >
                              {zh ? '防火墙' : 'Firewall'}
                            </Button>
                            <ActionMenu
                              zh={zh}
                              disabled={blocked}
                              menu={{ items: moreActionMenuItems(vm), onClick: () => setActiveInstance(vm) }}
                            />
                          </>
                        )}
                      </RowActions>
                    )}
                  />
                </>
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
                <Ec2QuotaRegionsTab
                  lang={lang}
                  isMobile={isMobile}
                  quotaCardRef={quotaCardRef}
                  quotaRegion={quotaRegion}
                  setQuotaRegion={setQuotaRegion}
                  quotaRegionSelectProps={quotaRegionSelectProps}
                  quotaLoading={quotaLoading}
                  quotas={quotas}
                  quotaOutdated={quotaOutdated}
                  onCheckQuota={handleCheckQuota}
                  regionStatuses={regionStatuses}
                  regionStatusLoading={regionStatusLoading}
                  regionStatusFilter={regionStatusFilter}
                  setRegionStatusFilter={setRegionStatusFilter}
                  regionStatusSearch={regionStatusSearch}
                  setRegionStatusSearch={setRegionStatusSearch}
                  filteredRegionStatuses={filteredRegionStatuses}
                  regionActionBusy={regionActionBusy}
                  onRefreshRegionStatuses={() => handleLoadRegionStatuses(false)}
                  onToggleRegionOptIn={handleToggleRegionOptIn}
                  onJumpToInstances={async (code) => {
                    setActiveTab('instances');
                    setListRegion(code);
                  }}
                  isFavorite={isFavorite}
                  toggleFavorite={toggleFavorite}
                />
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
                <Ec2ScanTab
                  lang={lang}
                  scanLoading={scanLoading}
                  scanData={scanData}
                  setScanData={setScanData}
                  onScanAll={handleScanAll}
                  onTerminated={(region) => ec2Inventory.forRegion(accountKey, region).invalidate()}
                  onJumpToRegion={async (targetRegion) => {
                    setActiveTab('instances');
                    setListRegion(targetRegion);
                  }}
                />
              ),
            },
          ],
        }}
      />

      {/* DrawerForm: Simplified One-Click EC2 Launch */}
      <DrawerForm
        open={launchDrawerOpen}
        onOpenChange={(open)=>{ if(!launching)setLaunchDrawerOpen(open) }}
        form={launchForm}
        width={isMobile ? '100%' : panelWidths.launch}
        title={
          <Space size={8} wrap>
            <span>{lang === 'zh' ? '创建 EC2 实例' : 'Create EC2 instance'}</span>
            {activeAccount && (
              <Tag icon={<UserOutlined />} color="blue" style={{ margin: 0 }}>
                {activeAccount.name}
              </Tag>
            )}
          </Space>
        }
        drawerProps={{
          rootClassName: 'instance-drawer instance-launch',
          maskClosable: false,
          keyboard: !launching,
          closable: !launching,
          destroyOnClose: false,
          extra: (
            <Space>
              <Button size="small" icon={<FolderOpenOutlined />} onClick={openTemplates}>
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
                    setTemplates(undefined);
                    setSelectedTplId(undefined);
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
          // Startup scripts can also contain credentials.
          const { password: _omit, userdata: _script, ...safeDraft } = allValues;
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
          render: () => (
            <LaunchFooter
              zh={zh}
              loading={launching}
              disabled={!activeAccount}
              cancel={() => setLaunchDrawerOpen(false)}
              submit={() => launchForm.submit()}
              price={
                estimate
                  ? (zh ? '预估月费 ' : 'Monthly estimate ') +
                    (estimatedRate ? '~' : '') +
                    '$' +
                    estimate.total.toFixed(2)
                  : zh
                    ? '报价不完整'
                    : 'Incomplete estimate'
              }
              summary={[
                launchRegion,
                selectedOsId,
                selectedInstanceType,
                advSummary.spot && 'Spot',
                sizes.disk_gb + ' GB gp3',
                advSummary.ipv6 && 'IPv6',
                '× ' + sizes.count,
              ]
                .filter(Boolean)
                .join(' · ')}
            />
          ),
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
                  description="t3.micro · Ubuntu 24.04 · 8GB"
                  style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                />
              </Col>
              <Col xs={12} sm={6} style={{ display: 'flex' }}>
                <CheckCard
                  value="socks5"
                  title={lang === 'zh' ? '一键 Socks5' : 'Socks5 Proxy'}
                  description={zh ? 't3.micro · Ubuntu · 自动部署代理' : 't3.micro · Ubuntu · Proxy'}
                  style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                />
              </Col>
              <Col xs={12} sm={6} style={{ display: 'flex' }}>
                <CheckCard
                  value="web"
                  title={lang === 'zh' ? '通用建站' : 'General Web'}
                  description="c7i-flex.large · 2C4G · 20GB"
                  style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                />
              </Col>
              <Col xs={12} sm={6} style={{ display: 'flex' }}>
                <CheckCard
                  value="windows"
                  title={lang === 'zh' ? 'Windows 桌面' : 'Windows RDP'}
                  description={zh ? 'c7i-flex.large · Win2022 中文 · 30GB' : 'c7i-flex.large · Win2022 (zh) · 30GB'}
                  style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                />
              </Col>
            </Row>
          </CheckCard.Group>
        </div>

        {/* Step 2: Mode Segmented */}
        <div style={{ marginBottom: 16 }}>
          <Segmented
            size={isMobile ? 'small' : 'middle'}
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
                        ? '3. 实例机型（AWS 官方实时月费）'
                        : '3. Instance Type (Live On-Demand)'}
                  </span>
                  {selectedTypeObj && (
                    <Tag color={isArmSelected ? 'purple' : 'blue'} style={{ margin: 0 }}>
                      {selectedTypeObj.arch}
                    </Tag>
                  )}
                  {!advSummary.spot && (
                    onDemandLoading && !activeOnDemandData ? (
                      <Tag color="green" style={{ margin: 0 }}>
                        {lang === 'zh' ? '获取官方实价…' : 'Loading prices…'}
                      </Tag>
                    ) : selectedOnDemandEntry ? (
                      <Tooltip
                        title={
                          lang === 'zh'
                            ? `基于 AWS 官方公开价（${launchRegion} · ${selectedOsFamily === 'windows' ? 'Windows' : 'Linux'} × 730h，免 IAM 权限）`
                            : `Official AWS public On-Demand price (${launchRegion} · ${selectedOsFamily} × 730h, IAM-free)`
                        }
                      >
                        <Tag color="green" style={{ margin: 0 }}>
                          {formatUsdMonthly(selectedOnDemandEntry.monthly)} ($
                          {selectedOnDemandEntry.hourly.toFixed(4)}/h)
                        </Tag>
                      </Tooltip>
                    ) : null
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
                            ? `基于 AWS ${launchRegion} (${selectedOsFamily === 'windows' ? 'Windows' : 'Linux'}) 最低 Spot 报价 × 730h（${selectedSpotEntry.cheapest_az}），实际可用区和价格可能不同`
                            : `Lowest Spot quote in ${launchRegion} × 730h (${selectedSpotEntry.cheapest_az}). Actual zone and price may differ.`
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
                      width={460}
                      modalProps={{ destroyOnClose: true }}
                      trigger={
                        <Button type="link" size="small" style={{ padding: 0, height: 'auto' }} icon={<PlusOutlined />}>
                          {lang === 'zh' ? '新建' : 'New'}
                        </Button>
                      }
                      onFinish={async (vals: any) => {
                        try {
                          const res = await api.createKeyPair(launchRegion, vals.key_name, true);
                          const blob = new Blob([res.key_material], { type: 'application/x-pem-file' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = `${res.key_name}.pem`;
                          a.click();
                          URL.revokeObjectURL(url);
                          if (!res.managed_id) {
                            message.warning(zh
                              ? '云端已创建密钥对，但未能托管。请立即确认并保管下载的 .pem 文件。'
                              : 'Key pair created, but vault save failed. Keep the downloaded .pem file.', 0);
                          } else message.success(
                            lang === 'zh'
                              ? `已创建密钥对 ${res.key_name}，已下载 .pem 并加密留存（可在实例「连接」窗口重新下载）`
                              : `Created ${res.key_name}, downloaded .pem & saved encrypted for Connect modal`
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
                      <ProFormText
                        name="key_name"
                        label={lang === 'zh' ? '密钥对名称' : 'Key Pair Name'}
                        placeholder="e.g. my-ec2-key"
                        rules={[{ required: true }]}
                        extra={
                          lang === 'zh'
                            ? '创建后会自动下载 .pem 私钥并在服务端加密留存，后续可在对应实例的「连接」窗口随时重新下载。'
                            : 'Automatically downloads .pem and stores an encrypted copy for re-download in the instance Connect modal.'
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
                    {sizes.disk_gb} GB gp3 (${(sizes.disk_gb * activeEbsRates.gp3).toFixed(2)}/mo)
                  </Tag>
                  {advSummary.data_disk_type && (
                    <Tag color="geekblue">
                      +{sizes.data_disk_gb} GB {advSummary.data_disk_type}
                    </Tag>
                  )}
                  <Tag>{sizes.count} {lang === 'zh' ? '台' : 'x'}</Tag>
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
                        min={minimumDisk}
                        max={16384}
                        fieldProps={{
                          style: { width: '100%' },
                          addonAfter: `$${(sizes.disk_gb * activeEbsRates.gp3).toFixed(2)}/mo`,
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
                                ? `st1 吞吐优化型 HDD（最低 125GB · $${activeEbsRates.st1}/GB/月）`
                                : `st1 Throughput Optimized HDD (min 125GB · $${activeEbsRates.st1}/GB/mo)`,
                          },
                          {
                            value: 'sc1',
                            label:
                              lang === 'zh'
                                ? `sc1 冷数据 HDD（最低 125GB · $${activeEbsRates.sc1}/GB/月）`
                                : `sc1 Cold HDD (min 125GB · $${activeEbsRates.sc1}/GB/mo)`,
                          },
                          {
                            value: 'gp3',
                            label:
                              lang === 'zh'
                                ? `gp3 通用型 SSD（最低 8GB · $${activeEbsRates.gp3}/GB/月）`
                                : `gp3 General Purpose SSD (min 8GB · $${activeEbsRates.gp3}/GB/mo)`,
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
                              addonAfter: `$${(
                                sizes.data_disk_gb *
                                (advSummary.data_disk_type === 'sc1'
                                  ? activeEbsRates.sc1
                                  : advSummary.data_disk_type === 'st1'
                                    ? activeEbsRates.st1
                                    : activeEbsRates.gp3)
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
        {estimate && (
          <div style={{ marginTop: 14 }}>
            <Typography.Text type="secondary">
              {zh ? '每台每月 · 计算 $' : 'Per VM / mo · Compute $'}
              {computeEstimate?.toFixed(2)}
              {zh ? ' · 磁盘 $' : ' · Disks $'}
              {estimate.disks.toFixed(2)} · IPv4 ${estimate.ipv4.toFixed(2)}
            </Typography.Text>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {zh
                  ? '按每台 1 个公网 IPv4、730 小时估算，未扣除免费额度，不含流量和额外服务。'
                  : 'Assumes one public IPv4 per instance and 730 h, before credits. Traffic and extras excluded.'}
                {estimatedRate && (zh ? ' 部分价格采用参考值。' : ' Includes fallback rates.')}
              </Typography.Text>
            </div>
          </div>
        )}
      </DrawerForm>

      {/* Modal: Launch Progress & One-Click Connect / Proxy Probe */}
      <Modal
        className="instance-dialog"
        open={Boolean(launchTracker?.open)}
        onCancel={() => setLaunchTracker(null)}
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
            onClick={() => setLaunchTracker(null)}
          >
            {lang === 'zh' ? '关闭' : 'Close'}
          </Button>,
        ]}
      >
        {launchTracker && (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Steps
              size="small"
              current={launchTracker.polling || launchTracker.pause ? 1 : 2}
              status={launchTracker.pause ? 'wait' : launchTracker.polling ? 'process' : 'finish'}
              items={[
                { title: zh ? '已提交' : 'Submitted' },
                { title: launchTracker.pause ? (zh ? '查询已暂停' : 'Checks paused')
                  : launchTracker.polling ? (zh ? '等待启动和公网 IPv4' : 'Waiting for startup and public IPv4')
                  : (zh ? '已运行' : 'Running') },
                { title: zh ? '连接信息' : 'Connection details' },
              ]}
            />
            {launchTracker.pause && (
              <Alert
                showIcon
                type="warning"
                message={launchTracker.pause === 'interrupted'
                  ? (zh ? '状态查询中断，已保留实例编号。' : 'Status check interrupted. Instance IDs retained.')
                  : launchTracker.pause === 'inactive'
                    ? (zh ? '部分实例已停止或正在退出，请核对状态。' : 'Some instances stopped or are shutting down. Check their status.')
                    : (zh ? '等待已超过 3 分钟，部分实例或公网 IPv4 尚未就绪。' : 'Instances or public IPv4 still pending after 3 minutes.')}
                description={zh ? '重新查询只检查原实例，不会再次创建。' : 'Retry checks the same instances without creating more.'}
                action={<Button onClick={() => setLaunchTracker(prev => prev
                  ? { ...prev, polling: true, pause: undefined } : prev)}>
                  {zh ? '重试查询' : 'Retry check'}
                </Button>}
              />
            )}
            {launchTracker.wavelengthNote && (
              <Alert type="info" showIcon message={launchTracker.wavelengthNote} />
            )}

            {launchTracker.instanceIds.map((id) => {
              const r = launchTracker.trackedInstances.find(vm => vm.instance_id === id);
              const state = r?.state ?? (launchTracker.pause ? 'unknown' : 'pending');
              return (
                <ProCard key={id} size="small" bordered>
                  <Space direction="vertical" style={{ width: '100%' }}>
                    <Space wrap>
                      <Typography.Text copyable code>{id}</Typography.Text>
                      <InstanceStatus state={state} zh={zh} />
                    </Space>
                    {r && <Addresses ips={[r.public_ip, r.ipv6].filter(Boolean)} />}
                    {!r?.public_ip || r.state !== 'running' ? (
                      <Typography.Text type="secondary">
                        {launchTracker.polling ? (zh ? '等待就绪…' : 'Waiting…') : (zh ? '尚未就绪' : 'Not ready')}
                      </Typography.Text>
                    ) : (() => {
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
                            <div className="instance-secret">
                              <Typography.Text copyable={{ text: launchTracker.password }}>
                                {zh ? '密码' : 'Password'}
                              </Typography.Text>
                              <Input.Password readOnly autoComplete="off" value={launchTracker.password} />
                            </div>
                          )}
                          {proxyUrl && (
                            <div className="instance-secret">
                              <Typography.Text copyable={{ text: proxyUrl }}>
                                {zh ? '代理链接' : 'Proxy URL'}
                              </Typography.Text>
                              <Input.Password readOnly autoComplete="off" value={proxyUrl} />
                            </div>
                          )}
                          <Space wrap>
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
                    })()}
                  </Space>
                </ProCard>
              );
            })}
          </Space>
        )}
      </Modal>

      {/* Modal: EC2 Firewall / Security Group Rules */}
      <Ec2FirewallModal
        lang={lang}
        isMobile={isMobile}
        open={fwOpen}
        onClose={() => setFwOpen(false)}
        region={listRegion}
        instance={activeInstance || null}
        loading={fwLoading}
        setLoading={setFwLoading}
        groups={fwGroups}
        selectedSg={fwSelectedSg}
        setSelectedSg={setFwSelectedSg}
        form={fwForm}
        onReload={loadFirewall}
      />

      {/* Modal: Termination Protection */}
      <Modal
        open={protectOpen}
        onCancel={() => setProtectOpen(false)}
        footer={null}
        title={
          lang === 'zh'
            ? `实例防误删保护 (${activeInstance?.instance_id})`
            : `Termination Protection (${activeInstance?.instance_id})`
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
                if (!activeInstance) return;
                setProtectLoading(true);
                try {
                  const res = await api.terminationProtection(listRegion, activeInstance.instance_id, checked);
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
              const found = templates?.find((t) => t.id === selectedTplId);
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
          loading={loadingTemplates}
          disabled={loadingTemplates}
          options={templates?.map((t) => ({
            value: t.id,
            label: `${t.name} (${t.region} / ${t.instance_type} / ${t.os_id})`,
          }))}
        />
      </Modal>

      {/* Modal: EC2 Connect & Credentials (Password / Key Pair / Reset Password) */}
      <Modal
        className="instance-dialog"
        open={Boolean(connectInstance)}
        onCancel={() => {
          credentialRequest.current++;
          setConnectInstance(null);
          setConnectCred(null);
        }}
        footer={null}
        width={panelWidths.connect}
        title={
          connectInstance ? (
            <Space wrap size={8} align="center">
              <span>{lang === 'zh' ? '连接 · ' : 'Connect · '}</span>
              <Typography.Text code style={{ fontSize: 13 }}>
                {connectInstance.name
                  ? `${connectInstance.name} · ${connectInstance.instance_id}`
                  : connectInstance.instance_id}
              </Typography.Text>
              <InstanceStatus state={connectInstance.state} zh={zh} />
              <Tag color="blue" style={{ margin: 0 }}>
                {listRegion}
              </Tag>
            </Space>
          ) : (
            ''
          )
        }
      >
        {connectInstance && (() => {
          const isWin = Boolean(connectInstance.platform?.toLowerCase().includes('win'));
          const fallbackUser = isWin ? 'Administrator' : 'root';
          const mainUser = connectCred?.login_username || fallbackUser;
          const keyUser = connectCred?.key_username || (isWin ? 'Administrator' : 'ec2-user');
          const keyName = connectInstance.key_name || connectCred?.managed_key?.key_name;

          const passwordCard = (
            <ProCard
              key="pwd-card"
              bordered
              size="small"
              title={
                <Space size={8}>
                  <LockOutlined style={{ color: connectCred?.saved_password ? '#52c41a' : undefined }} />
                  <span>
                    {lang === 'zh' ? '密码登录（面板加密托管）' : 'Password Login (Encrypted)'}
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
                  <div>
                    <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>
                      {lang === 'zh' ? '登录密码（点右侧眼睛可明文查看）' : 'Password'}
                    </Typography.Text>
                    <Input.Password readOnly value={connectCred.saved_password} />
                  </div>
                  {connectInstance.public_ip && (
                    <div>
                      <Typography.Text type="secondary" style={{ marginRight: 8 }}>
                        {isWin ? 'RDP:' : 'SSH:'}
                      </Typography.Text>
                      <Typography.Text copyable code>
                        {isWin
                          ? `${connectInstance.public_ip}:3389`
                          : `ssh ${connectCred.saved_username || 'root'}@${connectInstance.public_ip}`}
                      </Typography.Text>
                    </div>
                  )}
                </Space>
              ) : (
                <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                  {lang === 'zh'
                    ? '未托管登录密码。如需改用密码登录，可点击右上角「设置 / 重置密码」远程改密并自动加密保存。'
                    : 'No saved password yet. Click "Set / Reset Password" to configure and vault one.'}
                </Typography.Text>
              )}
            </ProCard>
          );

          const keyCard = (connectCred?.managed_key || connectInstance.key_name) ? (
            <ProCard
              key="key-card"
              bordered
              size="small"
              title={
                <Space size={8}>
                  <KeyOutlined style={{ color: '#1677ff' }} />
                  <span>
                    {lang === 'zh' ? `SSH 密钥登录 (${keyName})` : `SSH Key Pair (${keyName})`}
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
                {connectInstance.public_ip && !isWin && (
                  <div>
                    <Typography.Text type="secondary" style={{ marginRight: 8 }}>
                      {lang === 'zh' ? '连接命令：' : 'SSH Command:'}
                    </Typography.Text>
                    <Typography.Text copyable code>
                      {`ssh -i ${keyName}.pem ${keyUser}@${connectInstance.public_ip}`}
                    </Typography.Text>
                  </div>
                )}
                {isWin && (
                  <Button
                    size="small"
                    icon={<WindowsOutlined />}
                    onClick={async () => {
                      setActiveInstance(connectInstance);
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
          ) : null;

          const descColumns: any[] = [
            {
              title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4',
              dataIndex: 'public_ip',
              render: (_: any, r: Ec2Instance) =>
                r.public_ip ? (
                  <Space size={6}>
                    <Typography.Text copyable code>
                      {r.public_ip}
                    </Typography.Text>
                    {r.eip_allocation_id && (
                      <Tag color="gold" style={{ margin: 0 }}>
                        EIP
                      </Tag>
                    )}
                  </Space>
                ) : (
                  '-'
                ),
            },
            {
              title: lang === 'zh' ? '登录用户名' : 'Username',
              render: () => (
                <Space wrap size={6}>
                  <Typography.Text copyable code>
                    {mainUser}
                  </Typography.Text>
                  {connectCred?.saved_password && keyUser !== mainUser && (
                    <Tag style={{ margin: 0 }}>
                      {lang === 'zh' ? `私钥: ${keyUser}` : `Key: ${keyUser}`}
                    </Tag>
                  )}
                </Space>
              ),
            },
          ];

          if (connectInstance.ipv6) {
            descColumns.push({
              title: 'IPv6',
              span: isMobile ? 1 : 2,
              render: () => (
                <Typography.Text copyable code>
                  {connectInstance.ipv6}
                </Typography.Text>
              ),
            });
          }

          descColumns.push(
            {
              title: lang === 'zh' ? '系统镜像' : 'System AMI',
              render: (_: any, r: Ec2Instance) =>
                connectCred?.ami_name ? (
                  <Tooltip title={connectCred.ami_name}>
                    <Typography.Text ellipsis style={{ maxWidth: 260 }}>
                      {connectCred.ami_name}
                    </Typography.Text>
                  </Tooltip>
                ) : (
                  r.platform
                ),
            },
            {
              title: lang === 'zh' ? '密钥对' : 'Key Pair',
              render: (_: any, r: Ec2Instance) =>
                r.key_name ? <Tag style={{ margin: 0 }}>{r.key_name}</Tag> : '-',
            }
          );

          return (
            <ProCard ghost loading={connectCredLoading}>
              <Space direction="vertical" size={14} style={{ width: '100%', paddingTop: 4 }}>
                <ProDescriptions
                  column={isMobile ? 1 : 2}
                  bordered
                  size="small"
                  labelStyle={{ width: 96, whiteSpace: 'nowrap' }}
                  dataSource={connectInstance}
                  columns={descColumns}
                />
                {connectCred?.saved_password ? (
                  <>
                    {passwordCard}
                    {keyCard}
                  </>
                ) : (
                  <>
                    {keyCard}
                    {passwordCard}
                  </>
                )}
              </Space>
            </ProCard>
          );
        })()}
      </Modal>

      {/* ModalForm: Reset EC2 Login Password (Stop -> UserData -> Start + Auto-Sync Vault) */}
      <ModalForm
        open={Boolean(resetPwdTarget)}
        onOpenChange={(open) => {
          if (!open) setResetPwdTarget(null);
        }}
        form={resetPwdForm}
        width={panelWidths.password}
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
          const revision = credentialRequest.current;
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
            if (res.password_saved === false && revision !== credentialRequest.current) {
              message.warning(zh ? '原实例的密码已提交重置，但未能托管。' : 'Reset submitted for the previous instance, but vault save failed.', 0);
            } else if (res.password_saved === false) {
              modal.warning({
                title: zh ? '重置已提交，密码未能托管。请自行保存新密码。' : 'Reset submitted. Save the new password now, vault write failed.',
                content: <Input.Password readOnly value={vals.new_password.trim()} />,
              });
            } else message.success(
              lang === 'zh'
                ? `密码已重置并同步保存至「连接」凭据（${res.username}），实例正在开机，约 30–60 秒后可用新密码登录`
                : `Password reset & vaulted (${res.username}). Instance is booting (~30–60s).`,
              6
            );
            if (revision === credentialRequest.current && connectInstance?.instance_id === resetPwdTarget.instance_id) {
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
            if (revision === credentialRequest.current && connectInstance?.instance_id === targetId) {
              const matched = inventory.get().data?.find((x) => x.instance_id === targetId);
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
      <Ec2DetailDrawer
        lang={lang}
        isMobile={isMobile}
        instance={detailInstance}
        onClose={() => setDetailInstance(null)}
      />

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
        key={renameTargets.map((t) => t.instance_id).join(',')}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        title={
          (zh ? '修改实例名称' : 'Change instance name') +
          ' · ' +
          (renameTargets.length === 1 ? renameTargets[0].instance_id : renameTargets.length)
        }
        modalProps={{ destroyOnClose: true }}
        onFinish={async (vals: any) => {
          try {
            await api.renameInstances(
              listRegion,
              renameTargets.map((i) => i.instance_id),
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
        {renameTargets.length > 1 && (
          <Typography.Paragraph>
            {renameTargets.map((i) => i.instance_id).join(', ')}
          </Typography.Paragraph>
        )}
        <ProFormText
          name="name"
          label={lang === 'zh' ? '新名称 (Tag: Name)' : 'New Name'}
          initialValue={renameTargets.length === 1 ? renameTargets[0].name : ''}
          rules={[{ required: true }]}
        />
      </ModalForm>

      {/* ModalForm: Get Windows Password */}
      <ModalForm
        open={winPwdOpen}
        onOpenChange={setWinPwdOpen}
        title={lang === 'zh' ? `获取 Windows 密码 (${activeInstance?.instance_id})` : `Get Windows Password (${activeInstance?.instance_id})`}
        modalProps={{ destroyOnClose: true }}
        onFinish={async (vals: any) => {
          if (!activeInstance) return false;
          try {
            const res = await api.getWindowsPassword(
              listRegion,
              activeInstance.instance_id,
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

      {/* Reinstall OS */}
      <DrawerForm
        width={panelWidths.maintenance}
        submitter={{
          searchConfig: { submitText: zh ? '确认重装' : 'Confirm reinstall' },
          submitButtonProps: { danger: true },
        }}
        open={reinstallOpen}
        onOpenChange={setReinstallOpen}
        title={
          lang === 'zh'
            ? `重装系统 (${activeInstance?.instance_id})`
            : `Reinstall OS (${activeInstance?.instance_id})`
        }
        drawerProps={{ destroyOnClose: true, maskClosable: false }}
        initialValues={{ os_id: 'ubuntu-24.04', arch: 'x86_64' }}
        onFinish={async (vals: any) => {
          if (!activeInstance) return false;
          try {
            const res = await api.reinstallInstance(
              listRegion,
              activeInstance.instance_id,
              vals.os_id,
              vals.arch
            );
            message.success(
              lang === 'zh'
                ? `重装任务已提交 (${res.task_id})，新镜像：${res.ami_id}`
                : `Replace root volume task started: ${res.task_id}`
            );
            inventory.invalidate();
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
        <ProFormText
          name="confirm"
          label={zh ? '输入实例 ID 以确认' : 'Type the instance ID to confirm'}
          rules={[
            { required: true },
            {
              validator: (_, v) =>
                v === activeInstance?.instance_id
                  ? Promise.resolve()
                  : Promise.reject(new Error(zh ? '实例 ID 不匹配' : 'Instance ID mismatch')),
            },
          ]}
        />
        <ProFormSelect
          name="os_id"
          label={lang === 'zh' ? '目标系统' : 'Target OS'}
          options={allOsOptions}
          rules={[{ required: true }]}
        />
        <ProFormRadio.Group
          name="arch"
          label={lang === 'zh' ? '架构' : 'Architecture'}
          options={[
            { label: 'x86_64 (AMD/Intel)', value: 'x86_64' },
            { label: 'arm64 (Graviton)', value: 'arm64' },
          ]}
        />
      </DrawerForm>

      {/* ModalForm: Edit UserData */}
      <ModalForm
        open={userDataOpen}
        onOpenChange={setUserDataOpen}
        title={lang === 'zh' ? `编辑 UserData (${activeInstance?.instance_id})` : `Edit UserData (${activeInstance?.instance_id})`}
        modalProps={{ destroyOnClose: true }}
        initialValues={{ userdata: userDataInitial }}
        onFinish={async (vals: any) => {
          if (!activeInstance) return false;
          try {
            const res = await api.setUserData(listRegion, activeInstance.instance_id, vals.userdata || '');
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
      {ipInstance && (
        <Ec2MultiIpModal
          key={listRegion + ':' + ipInstance.instance_id}
          zh={zh}
          account={activeAccount?.name || accountKey}
          onClose={() => setIpInstance(undefined)}
          region={listRegion}
          instance={ipInstance}
          onReloadInstances={handleCheckInstances}
        />
      )}

      {/* ModalForm: Create Global Accelerator (AGA) */}
      <ModalForm
        open={agaOpen}
        onOpenChange={setAgaOpen}
        title={lang === 'zh' ? `创建 Global Accelerator (${activeInstance?.instance_id})` : `Create AGA (${activeInstance?.instance_id})`}
        modalProps={{ destroyOnClose: true }}
        initialValues={{
          name: activeInstance ? `aga-${activeInstance.instance_id}` : '',
          from_port: 1,
          to_port: 65535,
          protocol: 'TCP',
        }}
        onFinish={async (vals: any) => {
          if (!activeInstance) return false;
          try {
            const res = await api.createAga({ region: listRegion, instance_id: activeInstance.instance_id, ...vals });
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
